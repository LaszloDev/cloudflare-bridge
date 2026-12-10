// The token in a stored file's address (`GET /api/files/<token>`,
// cloudflare-bridge/worker/http/fileRoutes.ts). A file field's `url` cannot carry a session:
// it is opened as a link, and read by a job. The token is a signed statement
// instead: the object's key in the bucket and an expiry, with an HMAC-SHA256
// keyed by the Shopify app's client secret, the same construction as the
// standalone session cookie (cloudflare-bridge/worker/lib/shopify/standaloneSession.ts) under
// its own context string. Whoever holds the address can read that one object
// until the token expires; nothing else.
//
// The client secret is the one secret every deployment that runs the app
// has, a job's invocation included. `QUEUE_FORWARD_SECRET` is not used: every
// Preview knows it, so a Preview could sign an address production accepts.

import { bridgeConfig } from "bridge-app/bridge.config.mts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Keeps this signature apart from every other use of the client secret. */
const SIGNATURE_CONTEXT = `${bridgeConfig.slug}-file-url-v1`;

export type FileToken = {
  /** The object's key in the bucket. */
  key: string;
  /** Epoch seconds after which the token is refused; null: never. */
  expiresAt: number | null;
};

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromBase64Url = (value: string): Uint8Array | null => {
  if (/[^A-Za-z0-9_-]/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
};

const importKey = (secret: string, usage: "sign" | "verify") =>
  crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage]
  );

const signedTextOf = (payload: string): Uint8Array =>
  textEncoder.encode(`${SIGNATURE_CONTEXT}.${payload}`);

/** The token for `fileToken`: `<payload>.<signature>`, both base64url. */
export async function sealFileToken(
  fileToken: FileToken,
  secret: string
): Promise<string> {
  const payload = toBase64Url(textEncoder.encode(JSON.stringify(fileToken)));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await importKey(secret, "sign"),
    signedTextOf(payload)
  );
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Read a token. Null when it is malformed, signed with another secret, or
 * expired.
 */
export async function openFileToken(
  token: string | undefined,
  secret: string,
  now: Date = new Date()
): Promise<FileToken | null> {
  if (!token) return null;
  const [payload, signatureText, ...rest] = token.split(".");
  if (!payload || !signatureText || rest.length > 0) return null;
  const signature = fromBase64Url(signatureText);
  const payloadBytes = fromBase64Url(payload);
  if (!signature || !payloadBytes) return null;

  const valid = await crypto.subtle.verify(
    "HMAC",
    await importKey(secret, "verify"),
    signature,
    signedTextOf(payload)
  );
  if (!valid) return null;

  let fileToken: Partial<FileToken>;
  try {
    fileToken = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (typeof fileToken.key !== "string" || fileToken.key === "") return null;
  if (fileToken.expiresAt !== null && typeof fileToken.expiresAt !== "number") {
    return null;
  }
  if (
    fileToken.expiresAt !== null &&
    fileToken.expiresAt * 1000 <= now.getTime()
  ) {
    return null;
  }
  return { key: fileToken.key, expiresAt: fileToken.expiresAt };
}

/** Path prefix of a stored file's address. */
export const FILE_PATH_PREFIX = "/api/files/";

/** The token of a stored file's address; null for any other address. */
export const fileTokenOfUrl = (url: string): string | null => {
  let pathname: string;
  try {
    pathname = new URL(url, "https://files.invalid").pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith(FILE_PATH_PREFIX)) return null;
  const token = pathname.slice(FILE_PATH_PREFIX.length);
  return token === "" || token.includes("/") ? null : token;
};
