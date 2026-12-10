// The session of the admin app when it is opened outside the Shopify admin
// (its own address in a browser tab). There is no App Bridge session token
// there; a staff member signs in through Shopify (cloudflare-bridge/worker/http/standaloneAuth.ts)
// and the Worker hands the browser this cookie instead.
//
// The cookie is a signed statement, not a stored session: the shop, the
// Shopify staff member, the app's client id and an expiry, with an
// HMAC-SHA256 keyed by the app's client secret. It cannot be withdrawn before
// it expires, so it lives no longer than the sign-in Shopify granted (one
// day).

import { bridgeConfig } from "bridge-app/bridge.config.mts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** `__Host-`: the browser accepts it only as Secure, with Path=/, no Domain. */
export const STANDALONE_SESSION_COOKIE = `__Host-${bridgeConfig.slug}-session`;

/** Upper bound of a standalone session, whatever Shopify granted. */
export const STANDALONE_SESSION_MAX_SECONDS = 24 * 60 * 60;

/** Keeps this signature apart from every other use of the client secret. */
const SIGNATURE_CONTEXT = `${bridgeConfig.slug}-standalone-session-v1`;

export type StandaloneSession = {
  /** Canonical `<name>.myshopify.com` domain. */
  shopDomain: string;
  /** Shopify staff member id, the same id an App Bridge token carries. */
  userId: string;
  /** Client id of the Shopify app the sign-in was for. */
  apiKey: string;
  /** Epoch seconds after which the cookie is refused. */
  expiresAt: number;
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

const importKey = (apiSecret: string, usage: "sign" | "verify") =>
  crypto.subtle.importKey(
    "raw",
    textEncoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage]
  );

const signedTextOf = (payload: string): Uint8Array =>
  textEncoder.encode(`${SIGNATURE_CONTEXT}.${payload}`);

/** The cookie value for `session`: `<payload>.<signature>`, both base64url. */
export async function sealStandaloneSession(
  session: StandaloneSession,
  apiSecret: string
): Promise<string> {
  const payload = toBase64Url(textEncoder.encode(JSON.stringify(session)));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await importKey(apiSecret, "sign"),
    signedTextOf(payload)
  );
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Read a cookie value. Null when it is malformed, signed with another
 * secret, issued for another Shopify app, or expired.
 */
export async function openStandaloneSession(
  cookieValue: string | undefined,
  apiKey: string,
  apiSecret: string,
  now: Date = new Date()
): Promise<StandaloneSession | null> {
  if (!cookieValue) return null;
  const [payload, signatureText, ...rest] = cookieValue.split(".");
  if (!payload || !signatureText || rest.length > 0) return null;
  const signature = fromBase64Url(signatureText);
  const payloadBytes = fromBase64Url(payload);
  if (!signature || !payloadBytes) return null;

  const valid = await crypto.subtle.verify(
    "HMAC",
    await importKey(apiSecret, "verify"),
    signature,
    signedTextOf(payload)
  );
  if (!valid) return null;

  let session: Partial<StandaloneSession>;
  try {
    session = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (
    typeof session.shopDomain !== "string" ||
    typeof session.userId !== "string" ||
    typeof session.apiKey !== "string" ||
    typeof session.expiresAt !== "number"
  ) {
    return null;
  }
  if (session.apiKey !== apiKey) return null;
  if (session.expiresAt * 1000 <= now.getTime()) return null;
  return {
    shopDomain: session.shopDomain,
    userId: session.userId,
    apiKey: session.apiKey,
    expiresAt: session.expiresAt,
  };
}
