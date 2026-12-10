// The service user of a shop: the account automated callers (tests, scripts)
// act as. It is one `auth_user` row bound to the shop and to one
// `app_shopify_user` row, the "Service user" staff record its order events
// are attributed to.
//
// How an account maps to a shop and a staff member: the account row carries
// both ids (`shop_id`, `shopify_user_id`). A real staff member's
// `app_shopify_user.id` is their Shopify staff id, always positive; the
// service user is no Shopify staff member, so its row takes the shop's id
// with a minus sign: one per shop, and never an id Shopify hands out.

import { bridgeConfig } from "bridge-app/bridge.config.mts";
import { settings } from "bridge-app/settings";

import { eq } from "drizzle-orm";

import { openDatabase } from "../../db/client";
import { authApiKey, authUser } from "bridge-app/db/schema";
import { actionRegistry } from "bridge-app/generated/registry.generated";
import { createRuntime, createScope } from "../../runtime/runtime";
import { runInScope } from "../../runtime/scope";
import { ADMIN_ROLE, createAuth } from "./createAuth";

/** A service key is refused this long after it was made. */
export const SERVICE_KEY_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/** `app_shopify_user.id` of a shop's service user. */
export const serviceStaffIdOf = (shopId: string): string => `-${shopId}`;

/** `auth_user.id` of a shop's service user. */
export const serviceAccountIdOf = (shopId: string): string =>
  `service-${shopId}`;

export type IssuedServiceKey = {
  /** The key itself. It is stored nowhere and cannot be read again. */
  apiKey: string;
  apiKeyId: string;
  expiresAt: Date | null;
  accountId: string;
  /** The staff id requests with the key are attributed to. */
  userId: string;
};

/** The "Service user" staff record of the shop. */
async function storeServiceStaffMember(
  env: Env,
  request: Request,
  shopId: string
): Promise<void> {
  const runtime = createRuntime(env, { registry: actionRegistry });
  const scope = createScope(runtime, { shopId, request });
  await runInScope(scope, () =>
    settings.staff.remember(scope.api, shopId, serviceStaffIdOf(shopId), {
      firstName: "Service",
      lastName: "user",
      shopifyStaff: false,
    })
  );
}

/**
 * Make the shop's service user if it is missing, revoke the keys it has, and
 * make a new one. Null where API-key auth is off.
 */
export async function issueServiceKey(
  env: Env,
  request: Request,
  shop: { shopId: string; shopDomain: string }
): Promise<IssuedServiceKey | null> {
  const auth = createAuth(env, request.url);
  if (!auth) return null;

  await storeServiceStaffMember(env, request, shop.shopId);

  const database = openDatabase(env);
  const accountId = serviceAccountIdOf(shop.shopId);
  const userId = serviceStaffIdOf(shop.shopId);
  const now = new Date();
  // Written directly: better-auth's own endpoints cannot bind an account to
  // a shop (the two fields take no input), and this one signs in by key only.
  await database
    .insert(authUser)
    .values({
      id: accountId,
      name: `Service user (${shop.shopDomain})`,
      // An address nothing can be sent to; better-auth requires one.
      email: `${accountId}@service.${bridgeConfig.slug}.invalid`,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
      // The admin plugin lets this role impersonate other accounts.
      role: ADMIN_ROLE,
      shopId: shop.shopId,
      shopifyUserId: userId,
    })
    // An account that exists gets its role and its binding set again, so a
    // row changed by hand cannot keep a key pointed somewhere else.
    .onConflictDoUpdate({
      target: authUser.id,
      set: {
        role: ADMIN_ROLE,
        shopId: shop.shopId,
        shopifyUserId: userId,
        banned: false,
        updatedAt: now,
      },
    });

  // Revoked by deleting: a deleted key is refused like one never made.
  await database
    .delete(authApiKey)
    .where(eq(authApiKey.referenceId, accountId));

  const created = await auth.api.createApiKey({
    body: {
      userId: accountId,
      name: "service",
      expiresIn: SERVICE_KEY_LIFETIME_SECONDS,
    },
  });
  return {
    apiKey: created.key,
    apiKeyId: created.id,
    expiresAt: created.expiresAt ? new Date(created.expiresAt) : null,
    accountId,
    userId,
  };
}
