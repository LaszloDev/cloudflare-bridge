// App Bridge session tokens: the short-lived JWT the embedded admin app sends
// as `Authorization: Bearer <token>` on every API request. Verified by
// Shopify's library (HS256 over the app's client secret, audience, expiry
// and not-before with ten seconds of clock tolerance).

import { shopifyFor } from "./shopifyApi";

export type VerifiedSession = {
  /** Canonical `<name>.myshopify.com` domain, from the token's `dest`. */
  shopDomain: string;
  /** Shopify staff member id (`sub`), when the token carries one. */
  userId: string | undefined;
  /** Shopify's id of the admin session (`sid`). */
  sessionId: string | undefined;
};

const MYSHOPIFY_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export const isMyshopifyDomain = (value: string): boolean =>
  MYSHOPIFY_DOMAIN.test(value);

/**
 * Verify a session token for this app. Returns the shop and user, or null
 * when the token is malformed, signed with another secret, expired, not yet
 * valid, or issued for another app.
 */
export async function verifySessionToken(
  token: string,
  apiKey: string,
  apiSecret: string,
  apiVersion: string
): Promise<VerifiedSession | null> {
  let payload: Record<string, unknown>;
  try {
    payload = (await shopifyFor({
      apiKey,
      apiSecret,
      apiVersion,
    }).session.decodeSessionToken(token)) as unknown as Record<string, unknown>;
  } catch {
    // The library's message repeats the token; it is not passed on.
    return null;
  }
  // The library accepts a token without `exp`; Shopify always sets one.
  if (typeof payload.exp !== "number") return null;

  const destination = payload.dest ?? payload.iss;
  if (typeof destination !== "string") return null;
  let shopDomain: string;
  try {
    shopDomain = new URL(destination).host;
  } catch {
    return null;
  }
  if (!isMyshopifyDomain(shopDomain)) return null;

  return {
    shopDomain,
    userId: typeof payload.sub === "string" ? payload.sub : undefined,
    sessionId: typeof payload.sid === "string" ? payload.sid : undefined,
  };
}
