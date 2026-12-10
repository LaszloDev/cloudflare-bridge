// HMAC-SHA256 request signing for Worker-to-Preview calls. The signature
// covers the timestamp and the exact body bytes, so a captured request cannot
// be replayed later or with a different body.

import { bridgeConfig } from "bridge-app/bridge.config.mts";

const textEncoder = new TextEncoder();
const MAX_AGE_MS = 5 * 60 * 1000;

export const SIGNATURE_HEADER = `x-${bridgeConfig.slug}-signature`;

const importKey = (secret: string, usage: "sign" | "verify") =>
  crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage]
  );

const toHex = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const fromHex = (hex: string): Uint8Array | null => {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

/** Header value for `body`, signed now: `t=<epoch ms>,v1=<hex hmac>`. */
export async function signBody(secret: string, body: string): Promise<string> {
  const timestamp = Date.now();
  const key = await importKey(secret, "sign");
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(`${timestamp}.${body}`)
  );
  return `t=${timestamp},v1=${toHex(signature)}`;
}

/** True when `header` is a fresh, valid signature of `body`. */
export async function verifyBody(
  secret: string,
  body: string,
  header: string | null | undefined
): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(",").map((part) => part.split("=") as [string, string])
  );
  const timestamp = Number(parts.t);
  const signature = fromHex(parts.v1 ?? "");
  if (!Number.isFinite(timestamp) || !signature) return false;
  if (Math.abs(Date.now() - timestamp) > MAX_AGE_MS) return false;

  const key = await importKey(secret, "verify");
  return crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    textEncoder.encode(`${timestamp}.${body}`)
  );
}
