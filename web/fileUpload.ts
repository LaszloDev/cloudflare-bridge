// Files in the params of an action. A request to `/api/gadget` is JSON, and
// a `File` has no JSON form (it would arrive as `{}`), so a file is sent as
// the previous platform's base64 file input:
//
//   { file: <File> }  →  { base64, fileName, mimeType }
//
// which is what a file field takes from `api.<model>.create({ file: { file } })`.
// A bare `File` as a value is sent the same way. The Worker stores the bytes
// (cloudflare-bridge/worker/runtime/files.ts).

/** Largest file the Worker takes (`MAX_FILE_BYTES` in cloudflare-bridge/worker/runtime/files.ts). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export class FileTooLargeError extends Error {
  constructor(fileName: string | undefined) {
    super(
      `${fileName ? `"${fileName}"` : "The file"} is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB and cannot be uploaded`
    );
    this.name = "FileTooLargeError";
  }
}

export type Base64FileInput = {
  base64: string;
  fileName?: string;
  mimeType?: string;
};

const isBlob = (value: unknown): value is Blob =>
  typeof Blob !== "undefined" && value instanceof Blob;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

/** Bytes per `String.fromCharCode` call; a multiple of 3, so parts join. */
const BASE64_PART_BYTES = 0x8000 * 3;

const toBase64 = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let base64 = "";
  for (let start = 0; start < bytes.length; start += BASE64_PART_BYTES) {
    base64 += btoa(
      String.fromCharCode(...bytes.subarray(start, start + BASE64_PART_BYTES))
    );
  }
  return base64;
};

const fileInputOf = async (
  blob: Blob,
  given: { fileName?: unknown; mimeType?: unknown } = {}
): Promise<Base64FileInput> => {
  const ownName =
    typeof File !== "undefined" && blob instanceof File ? blob.name : undefined;
  const fileName =
    typeof given.fileName === "string" ? given.fileName : ownName;
  if (blob.size > MAX_UPLOAD_BYTES) throw new FileTooLargeError(fileName);
  const mimeType =
    typeof given.mimeType === "string" ? given.mimeType : blob.type;
  return {
    base64: await toBase64(blob),
    ...(fileName ? { fileName } : {}),
    ...(mimeType ? { mimeType } : {}),
  };
};

const FILE_INPUT_KEYS = new Set(["file", "fileName", "mimeType"]);

/** The platform's file input: `{ file: <File>, fileName?, mimeType? }`. */
const isFileInput = (
  value: Record<string, unknown>
): value is { file: Blob; fileName?: unknown; mimeType?: unknown } =>
  isBlob(value.file) &&
  Object.keys(value).every((key) => FILE_INPUT_KEYS.has(key));

const encodeValue = async (value: unknown): Promise<unknown> => {
  if (isBlob(value)) return fileInputOf(value);

  if (Array.isArray(value)) {
    const items = await Promise.all(value.map((item) => encodeValue(item)));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }

  if (isPlainObject(value)) {
    return isFileInput(value)
      ? fileInputOf(value.file, value)
      : encodeEntries(value);
  }

  return value;
};

const encodeEntries = async (
  value: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  let changed = false;
  const encoded: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    encoded[key] = await encodeValue(entry);
    if (encoded[key] !== entry) changed = true;
  }
  return changed ? encoded : value;
};

/**
 * A copy of an action's params with every file in them replaced by its
 * base64 file input. Params without files are returned as they are.
 *
 * The params themselves are never read as one file input: in
 * `create({ file: <File> })` the key `file` is the model's field.
 */
export async function encodeFiles(params: unknown): Promise<unknown> {
  return isPlainObject(params) ? encodeEntries(params) : encodeValue(params);
}
