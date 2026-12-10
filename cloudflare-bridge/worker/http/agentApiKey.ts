// AGENT_API_KEY: lets scripts and agents call the admin API without a Shopify
// App Bridge session (the Worker's counterpart of a Gadget API key).
//
// The request sends `Authorization: Bearer <AGENT_API_KEY>` and names the
// shop in `X-Shopify-Shop-Domain`. It is accepted only when the secret is
// set, at least 32 characters long, and the Worker runs in a Preview or in
// local dev; any other value of ENVIRONMENT, a missing one included, counts
// as production and never accepts it. Only the admin API routes guarded by
// requireShopifySession take it. The shop must already be authorized here: the caller
// (requireShopifySession) looks up its stored offline token as for any other
// session. The request carries no staff member, so actions attribute what it
// does to "agent" (api/lib/order/resolveOrderEventActor.ts).

import { isNonProductionEnvironment } from "../lib/environment";
import {
  isMyshopifyDomain,
  type VerifiedSession,
} from "../lib/shopify/sessionToken";

/** A shorter secret counts as unset: there is no limit on failed tries. */
const MINIMUM_KEY_LENGTH = 32;

const sha256 = async (value: string): Promise<Uint8Array> =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  );

/**
 * Compare two strings in time that does not depend on where they differ:
 * both are hashed first, so the loop always runs over 32 bytes, whatever
 * their lengths.
 */
export async function constantTimeEquals(
  candidate: string,
  expected: string
): Promise<boolean> {
  const [candidateHash, expectedHash] = await Promise.all([
    sha256(candidate),
    sha256(expected),
  ]);
  let difference = 0;
  for (let index = 0; index < expectedHash.length; index += 1) {
    difference |= candidateHash[index] ^ expectedHash[index];
  }
  return difference === 0;
}

/**
 * The session of a request that presents AGENT_API_KEY for a shop; null when
 * the key is not set or too short, not accepted in this environment, wrong,
 * or the shop header is missing or not a myshopify domain.
 */
export async function agentSessionOf(
  env: Env,
  bearerToken: string,
  shopDomainHeader: string | undefined
): Promise<VerifiedSession | null> {
  const agentApiKey = env.AGENT_API_KEY;
  if (!agentApiKey || agentApiKey.length < MINIMUM_KEY_LENGTH) return null;
  if (!isNonProductionEnvironment(env)) return null;

  const shopDomain = shopDomainHeader?.trim().toLowerCase();
  if (!shopDomain || !isMyshopifyDomain(shopDomain)) return null;

  if (!(await constantTimeEquals(bearerToken, agentApiKey))) return null;

  return { shopDomain, userId: undefined, sessionId: undefined };
}
