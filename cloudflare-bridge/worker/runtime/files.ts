// File fields. The previous platform kept a file field's bytes in its own
// storage; here they are objects in the R2 bucket bound as `FILES`, and the
// field's column holds `{ key, fileName, mimeType, byteSize }`.
//
//   - Written through a model action (`api.<model>.create/update`, and the
//     admin app through `POST /api/gadget`): the bytes are stored before the
//     action's `run`, so the action sees a stored file.
//   - Read: a value with a `key` gets a `url` made at that moment (a signed
//     address of this deployment, cloudflare-bridge/worker/lib/files/fileToken.ts). A value
//     without a `key` was copied from the previous platform and is returned
//     as stored.
//   - Deleted or replaced: the object goes with the row's value.
//
// One bucket holds every use case, apart by the first part of the key:
// `<use case>/<shop id>/<record id>/<file name>`. The file name in the key
// is reduced to safe characters; the value's `fileName` is the name as it
// was uploaded.

import { settings } from "bridge-app/settings";

import {
  FILE_PATH_PREFIX,
  openFileToken,
  sealFileToken,
} from "../lib/files/fileToken";
import type { FileFieldSettings } from "./bridgeSettings";
import { RuntimeUsageError } from "./errors";
import { workerLogger } from "./logger";
import type { ModelMetadata } from "./metadata";
import type { RecordData } from "./record";

export type { FileFieldSettings };

/**
 * Every file field, by model: the app's `fileFields` setting. The Drizzle
 * schema knows these columns only as JSON.
 */
const fileFields = () => settings.fileFields;

export const fileFieldsOf = (
  modelName: string
): [fieldName: string, settings: FileFieldSettings][] =>
  Object.entries(fileFields()[modelName] ?? {});

export const isFileField = (modelName: string, fieldName: string): boolean =>
  fileFields()[modelName]?.[fieldName] !== undefined;

/** Largest file a field takes. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * How long the address of a private file works. It is put into a queued
 * job's params (`processUploadedRateSheet`), so it has to outlast the wait
 * in the queue and the queue's retries.
 */
export const PRIVATE_FILE_URL_SECONDS = 24 * 60 * 60;

/** What a file field's column holds for a file in the bucket. */
export type StoredFile = {
  key: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof Blob);

export const isStoredFile = (value: unknown): value is StoredFile =>
  isPlainObject(value) && typeof value.key === "string" && value.key !== "";

/** The bucket key of a field's value; undefined for a legacy or empty one. */
const storedKeyOf = (value: unknown): string | undefined =>
  isStoredFile(value) ? value.key : undefined;

/**
 * A file field's value as it is written: the `url` of a stored file is made
 * on read and never kept.
 */
export const fileValueToStore = (value: unknown): unknown => {
  if (!isStoredFile(value) || !("url" in value)) return value;
  const { url: _computedUrl, ...stored } = value as StoredFile & {
    url: unknown;
  };
  return stored;
};

const MAX_FILE_NAME_LENGTH = 120;

/** A file name as one safe part of a key: no path, no control characters. */
export const sanitizeFileName = (fileName: string): string => {
  const lastPart = fileName.split(/[\\/]/).pop() ?? "";
  const safe = lastPart
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+/, "")
    .slice(-MAX_FILE_NAME_LENGTH);
  return safe === "" ? "file" : safe;
};

/** A file name as the record shows it: the name alone, without a path. */
const displayFileName = (fileName: string | undefined): string => {
  const lastPart = (fileName ?? "").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const shown = lastPart.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return shown === "" ? "file" : shown.slice(-MAX_FILE_NAME_LENGTH);
};

/**
 * The key of a new upload. Every upload gets a key of its own (the random
 * part), so a replaced file's object stays whole until the record points at
 * the new one, two writers never share an object, and an address of an older
 * file never opens a newer one.
 */
export const fileKey = (
  useCase: string,
  shopId: string,
  recordId: string,
  fileName: string
): string =>
  `${useCase}/${shopId}/${recordId}/${crypto.randomUUID().slice(0, 8)}-${sanitizeFileName(fileName)}`;

const bucketOf = (env: Env): R2Bucket => {
  if (!env.FILES) {
    throw new Error("File storage is not configured (no FILES bucket)");
  }
  return env.FILES;
};

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Adds the `url` to a stored file value; other values pass unchanged. */
export type FileUrlSigner = (
  settings: FileFieldSettings,
  value: unknown
) => Promise<unknown>;

/**
 * The signer for one request scope. `baseUrl` is the scope's own address
 * (ends in `/`, or empty when the deployment has none). Without the client
 * secret no address can be signed, and values are returned as stored.
 */
export const fileUrlSignerOf = (
  env: Env,
  baseUrl: string
): FileUrlSigner | undefined => {
  const secret = env.SHOPIFY_API_SECRET;
  if (!secret) return undefined;
  const origin = baseUrl.replace(/\/+$/, "");
  return async (settings, value) => {
    if (!isStoredFile(value)) return value;
    const token = await sealFileToken(
      {
        key: value.key,
        expiresAt: settings.publicAccess
          ? null
          : Math.floor(Date.now() / 1000) + PRIVATE_FILE_URL_SECONDS,
      },
      secret
    );
    return { ...value, url: `${origin}${FILE_PATH_PREFIX}${token}` };
  };
};

/** Give the loaded rows' file values their `url`. */
export async function attachFileUrls(
  signer: FileUrlSigner | undefined,
  model: ModelMetadata,
  rows: RecordData[],
  selectedFields: ReadonlySet<string>
): Promise<void> {
  if (!signer) return;
  for (const [fieldName, settings] of fileFieldsOf(model.name)) {
    if (!selectedFields.has(fieldName)) continue;
    for (const row of rows) {
      row[fieldName] = await signer(settings, row[fieldName]);
    }
  }
}

/**
 * The object a file address names, straight from the bucket. Null when the
 * token is not one of this deployment's, has expired, or its object is gone.
 */
export async function readFileByToken(
  env: Env,
  token: string
): Promise<R2ObjectBody | null> {
  if (!env.SHOPIFY_API_SECRET || !env.FILES) return null;
  const fileToken = await openFileToken(token, env.SHOPIFY_API_SECRET);
  if (!fileToken) return null;
  return env.FILES.get(fileToken.key);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

type FileBytes = {
  bytes: ArrayBuffer | Uint8Array;
  byteSize: number;
  fileName: string | undefined;
  mimeType: string | undefined;
};

const tooLarge = (model: ModelMetadata, fieldName: string) =>
  new RuntimeUsageError(
    `${model.name}.${fieldName}: the file is larger than ${MAX_FILE_BYTES / (1024 * 1024)} MB`
  );

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const decodeBase64 = (
  model: ModelMetadata,
  fieldName: string,
  base64: string
): Uint8Array => {
  // A data URL (`data:text/csv;base64,…`) is accepted too.
  const text = base64.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (Math.floor((text.length * 3) / 4) - 2 > MAX_FILE_BYTES) {
    throw tooLarge(model, fieldName);
  }
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new RuntimeUsageError(
      `${model.name}.${fieldName}: base64 is not valid base64`
    );
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

/**
 * A response's body, or undefined once it is longer than the limit (the rest
 * is then not read): the length header is the sender's word only.
 */
const readUpTo = async (
  response: Response,
  maxBytes: number
): Promise<ArrayBuffer | undefined> => {
  if (!response.body) return new ArrayBuffer(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteSize = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    byteSize += value.byteLength;
    if (byteSize > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(byteSize);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
};

const copyFromUrl = async (
  model: ModelMetadata,
  fieldName: string,
  copyUrl: string
): Promise<FileBytes> => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(copyUrl);
  } catch {
    throw new RuntimeUsageError(
      `${model.name}.${fieldName}: copyURL is not an address`
    );
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new RuntimeUsageError(
      `${model.name}.${fieldName}: copyURL must be an http(s) address`
    );
  }
  const response = await fetch(parsedUrl);
  if (!response.ok) {
    throw new Error(
      `${model.name}.${fieldName}: copyURL answered HTTP ${response.status}`
    );
  }
  if (Number(response.headers.get("content-length") ?? 0) > MAX_FILE_BYTES) {
    throw tooLarge(model, fieldName);
  }
  const bytes = await readUpTo(response, MAX_FILE_BYTES);
  if (!bytes) throw tooLarge(model, fieldName);
  return {
    bytes,
    byteSize: bytes.byteLength,
    fileName: decodeURIComponent(parsedUrl.pathname.split("/").pop() ?? ""),
    mimeType: response.headers.get("content-type")?.split(";")[0]?.trim(),
  };
};

/**
 * The bytes a file input carries, or undefined when the value is not an
 * upload. The forms are the previous platform's: `{ base64 }`, `{ copyURL }`
 * and `{ file: <Blob> }`, each with optional `fileName` and `mimeType`; a
 * bare Blob is taken too.
 */
const bytesOfInput = async (
  model: ModelMetadata,
  fieldName: string,
  input: unknown
): Promise<FileBytes | undefined> => {
  if (input instanceof Blob) {
    return {
      bytes: await input.arrayBuffer(),
      byteSize: input.size,
      fileName: input instanceof File ? input.name : undefined,
      mimeType: textOf(input.type),
    };
  }
  if (!isPlainObject(input)) return undefined;

  if (input.directUploadToken !== undefined) {
    throw new RuntimeUsageError(
      `${model.name}.${fieldName}: direct upload tokens are not supported; send the file itself`
    );
  }
  let fileBytes: FileBytes | undefined;
  if (input.file instanceof Blob) {
    fileBytes = await bytesOfInput(model, fieldName, input.file);
  } else if (typeof input.base64 === "string") {
    const bytes = decodeBase64(model, fieldName, input.base64);
    fileBytes = {
      bytes,
      byteSize: bytes.byteLength,
      fileName: undefined,
      mimeType: undefined,
    };
  } else if (typeof input.copyURL === "string") {
    fileBytes = await copyFromUrl(model, fieldName, input.copyURL);
  }
  if (!fileBytes) return undefined;
  return {
    ...fileBytes,
    fileName: textOf(input.fileName) ?? textOf(fileBytes.fileName),
    mimeType: textOf(input.mimeType) ?? fileBytes.mimeType,
  };
};

/** True when a file field's input asks the Worker to fetch an address. */
export const isCopyUrlInput = (input: unknown): boolean =>
  isPlainObject(input) && input.copyURL !== undefined;

const sameStoredValue = (input: unknown, existing: unknown): boolean => {
  if (!isPlainObject(input) || !isPlainObject(existing)) return false;
  if (typeof existing.key === "string") return input.key === existing.key;
  return (
    input.key === undefined &&
    typeof existing.url === "string" &&
    input.url === existing.url
  );
};

export type FileUploadTarget = {
  env: Env;
  model: ModelMetadata;
  /** The shop the objects belong to; never taken from the caller's input. */
  shopId: () => string;
  /** The record's id; for a new record it is set aside at the first call. */
  recordId: () => Promise<string>;
  /** The record's stored values before the action. */
  existing: RecordData;
};

/**
 * Store the uploads among an action's field params and put the stored value
 * in their place: `fields.file` goes from `{ base64, fileName, mimeType }`
 * to `{ key, fileName, mimeType, byteSize }`. Returns the keys written.
 *
 * A caller cannot point a field at an object by naming its key: a value that
 * is not an upload must be the record's own current value (it is then left
 * out, nothing changes) or null.
 */
export async function storeFileInputs(
  target: FileUploadTarget,
  fields: RecordData
): Promise<string[]> {
  const { env, model, existing } = target;
  const storedKeys: string[] = [];

  for (const [fieldName, settings] of fileFieldsOf(model.name)) {
    const input = fields[fieldName];
    if (input === undefined || input === null) continue;

    const upload = await bytesOfInput(model, fieldName, input);
    if (!upload) {
      if (sameStoredValue(input, existing[fieldName])) {
        delete fields[fieldName];
        continue;
      }
      throw new RuntimeUsageError(
        `${model.name}.${fieldName} must be a file: { file }, { base64, fileName, mimeType } or { copyURL }`
      );
    }
    if (!settings.useCase) {
      throw new RuntimeUsageError(
        `${model.name}.${fieldName} takes no uploads`
      );
    }
    if (upload.byteSize > MAX_FILE_BYTES) throw tooLarge(model, fieldName);

    const fileName = displayFileName(upload.fileName);
    const key = fileKey(
      settings.useCase,
      target.shopId(),
      await target.recordId(),
      fileName
    );
    const mimeType = upload.mimeType ?? "application/octet-stream";
    await bucketOf(env).put(key, upload.bytes, {
      httpMetadata: { contentType: mimeType },
      customMetadata: {
        model: model.name,
        field: fieldName,
        fileName: sanitizeFileName(fileName),
      },
    });
    storedKeys.push(key);
    const stored: StoredFile = {
      key,
      fileName,
      mimeType,
      byteSize: upload.byteSize,
    };
    fields[fieldName] = stored;
  }
  return storedKeys;
}

/** The bucket keys in the file fields of a stored row. */
export const fileKeysOfRow = (
  modelName: string,
  row: RecordData | null | undefined
): string[] =>
  row
    ? fileFieldsOf(modelName).flatMap(([fieldName]) => {
        const key = storedKeyOf(row[fieldName]);
        return key === undefined ? [] : [key];
      })
    : [];

/** Delete objects. A failure is logged, never thrown: the row is the truth. */
export async function deleteStoredFiles(
  env: Env,
  keys: readonly string[]
): Promise<void> {
  if (keys.length === 0 || !env.FILES) return;
  try {
    await env.FILES.delete([...keys]);
  } catch (error) {
    workerLogger.warn(
      {
        event: "file_delete_failed",
        keys,
        error: error instanceof Error ? error.message : String(error),
      },
      "Could not delete stored files"
    );
  }
}

/**
 * Run a write on rows of a model and delete the objects no row value names
 * afterwards: the files of deleted rows, replaced files, and uploads
 * (`newKeys`) of a write that did not keep them. `readKeys` reads the keys
 * the rows hold at that moment.
 */
export async function withFileCleanup<Result>(
  env: Env,
  modelName: string,
  readKeys: () => Promise<string[]>,
  write: () => Promise<Result>,
  newKeys: readonly string[] = []
): Promise<Result> {
  if (fileFieldsOf(modelName).length === 0) return write();
  const keysBefore = await readKeys();
  if (keysBefore.length === 0 && newKeys.length === 0) return write();
  try {
    return await write();
  } finally {
    let keysAfter: string[] | undefined;
    try {
      keysAfter = await readKeys();
    } catch {
      // Without a reading of the rows nothing is known to be unused.
      keysAfter = undefined;
    }
    if (keysAfter) {
      const kept = new Set(keysAfter);
      await deleteStoredFiles(
        env,
        [...new Set([...keysBefore, ...newKeys])].filter(
          (key) => !kept.has(key)
        )
      );
    }
  }
}
