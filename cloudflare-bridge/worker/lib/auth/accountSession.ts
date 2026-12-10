// Who an account stands for in the app's API. An account (`auth_user`) names
// the shop it acts for and the staff member it acts as; the answer has the
// shape the two Shopify ways of identifying a request end in
// (cloudflare-bridge/worker/http/session.ts): the shop's domain and a staff id.
//
// The shop comes from the account, never from the request, so neither a key
// nor a password sign-in can be pointed at another shop. The shop must have
// installed this environment's Shopify app: its stored credentials supply
// the domain.

import { and, eq } from "drizzle-orm";

import { openDatabase } from "../../db/client";
import { authUser } from "bridge-app/db/schema";
import { findCredentialsByShopId } from "../shopify/credentials";
import { createAuth, isApiKeyAuthOn } from "./createAuth";

export type AccountSession = {
  /** Canonical `<name>.myshopify.com` domain of the account's shop. */
  shopDomain: string;
  shopId: string;
  /** `app_shopify_user.id` of the staff member the account acts as. */
  userId: string;
};

/**
 * The session of an account; null when the account is gone, banned or bound
 * to no shop, or the shop has not installed this environment's app.
 */
export async function sessionOfAccount(
  env: Env,
  accountId: string
): Promise<AccountSession | null> {
  if (!env.SHOPIFY_API_KEY) return null;
  const database = openDatabase(env);
  const [account] = await database
    .select({
      shopId: authUser.shopId,
      shopifyUserId: authUser.shopifyUserId,
      banned: authUser.banned,
    })
    .from(authUser)
    .where(eq(authUser.id, accountId))
    .limit(1);
  if (!account || account.banned || !account.shopId || !account.shopifyUserId) {
    return null;
  }

  const credentials = await findCredentialsByShopId(
    database,
    env.SHOPIFY_API_KEY,
    account.shopId
  );
  if (!credentials) return null;

  return {
    shopDomain: credentials.shopDomain,
    shopId: account.shopId,
    userId: account.shopifyUserId,
  };
}

/**
 * True when the staff member's account in the shop is banned. A ban shuts a
 * person out whichever way they are identified, Shopify's ways included
 * (cloudflare-bridge/worker/http/session.ts). False where accounts are off or the person has
 * none.
 */
export async function isBannedStaffMember(
  env: Env,
  shopId: string,
  shopifyUserId: string | null | undefined
): Promise<boolean> {
  if (!isApiKeyAuthOn(env) || !shopifyUserId) return false;
  const [account] = await openDatabase(env)
    .select({ banned: authUser.banned })
    .from(authUser)
    .where(
      and(
        eq(authUser.shopId, shopId),
        eq(authUser.shopifyUserId, shopifyUserId)
      )
    )
    .limit(1);
  return account?.banned === true;
}

/**
 * The session of a password sign-in, read from better-auth's session cookie;
 * null without the secret, without a valid cookie, and whenever the account
 * has no session (see `sessionOfAccount`). While an admin acts as another
 * account, the cookie's session is that other account's.
 */
export async function openSignedInSession(
  env: Env,
  request: Request
): Promise<AccountSession | null> {
  const auth = createAuth(env, request.url);
  if (!auth) return null;
  const signedIn = await auth.api.getSession({ headers: request.headers });
  if (!signedIn) return null;
  return sessionOfAccount(env, signedIn.user.id);
}
