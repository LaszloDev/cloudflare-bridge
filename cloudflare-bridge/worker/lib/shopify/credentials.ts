// Stored offline tokens: save after token exchange, read for Admin API calls,
// refresh when the one-hour token is about to expire, delete when Shopify
// no longer accepts them (the next app open then exchanges a new one).
//
// Two requests may refresh the same shop at once. The refreshed token is
// stored only if the row still holds the refresh token that was used; the
// request that loses reads the winner's token instead of overwriting it.

import { and, eq } from "drizzle-orm";

import type { Database } from "../../db/client";
import { shopifyCredentials, type ShopifyCredentials } from "bridge-app/db/schema";
import { shopifyAppConfigOf } from "./shopifyApi";
import {
  refreshOfflineToken,
  ShopifyTokenError,
  type OfflineToken,
} from "./tokenExchange";

/** Refresh a token this long before Shopify would reject it. */
const REFRESH_MARGIN_MILLISECONDS = 5 * 60 * 1000;

export class MissingShopCredentialsError extends Error {
  constructor(shopId: string) {
    super(
      `No Shopify access token is stored for shop ${shopId} in this environment. Open the app from the Shopify admin once to authorize it.`
    );
    this.name = "MissingShopCredentialsError";
  }
}

export async function saveOfflineToken(
  database: Database,
  apiKey: string,
  shop: { shopDomain: string; shopId: string },
  token: OfflineToken,
  nowMilliseconds: number = Date.now()
): Promise<void> {
  const values = {
    shopId: shop.shopId,
    accessToken: token.accessToken,
    accessTokenExpiresAt:
      token.accessTokenExpiresAt === null
        ? null
        : new Date(token.accessTokenExpiresAt),
    refreshToken: token.refreshToken,
    refreshTokenExpiresAt:
      token.refreshTokenExpiresAt === null
        ? null
        : new Date(token.refreshTokenExpiresAt),
    scope: token.scope,
    updatedAt: new Date(nowMilliseconds),
  };
  await database
    .insert(shopifyCredentials)
    .values({
      apiKey,
      shopDomain: shop.shopDomain,
      createdAt: new Date(nowMilliseconds),
      ...values,
    })
    .onConflictDoUpdate({
      target: [shopifyCredentials.apiKey, shopifyCredentials.shopDomain],
      set: values,
    });
}

export const findCredentialsByDomain = async (
  database: Database,
  apiKey: string,
  shopDomain: string
): Promise<ShopifyCredentials | undefined> =>
  (
    await database
      .select()
      .from(shopifyCredentials)
      .where(
        and(
          eq(shopifyCredentials.apiKey, apiKey),
          eq(shopifyCredentials.shopDomain, shopDomain)
        )
      )
      .limit(1)
  )[0];

export const findCredentialsByShopId = async (
  database: Database,
  apiKey: string,
  shopId: string
): Promise<ShopifyCredentials | undefined> =>
  (
    await database
      .select()
      .from(shopifyCredentials)
      .where(
        and(
          eq(shopifyCredentials.apiKey, apiKey),
          eq(shopifyCredentials.shopId, shopId)
        )
      )
      .limit(1)
  )[0];

/** True when the stored token is still usable for a few minutes. */
export const isTokenFresh = (
  credentials: Pick<ShopifyCredentials, "accessTokenExpiresAt">,
  nowMilliseconds: number = Date.now()
): boolean =>
  credentials.accessTokenExpiresAt === null ||
  credentials.accessTokenExpiresAt.getTime() - REFRESH_MARGIN_MILLISECONDS >
    nowMilliseconds;

/**
 * True when the stored credentials can still produce a working token: the
 * access token is fresh, or a refresh token exists that has not expired.
 */
export const canStillAuthorize = (
  credentials: Pick<
    ShopifyCredentials,
    "accessTokenExpiresAt" | "refreshToken" | "refreshTokenExpiresAt"
  >,
  nowMilliseconds: number = Date.now()
): boolean =>
  isTokenFresh(credentials, nowMilliseconds) ||
  (credentials.refreshToken !== null &&
    (credentials.refreshTokenExpiresAt === null ||
      credentials.refreshTokenExpiresAt.getTime() > nowMilliseconds));

export async function deleteCredentials(
  database: Database,
  apiKey: string,
  shopDomain: string
): Promise<void> {
  await database
    .delete(shopifyCredentials)
    .where(
      and(
        eq(shopifyCredentials.apiKey, apiKey),
        eq(shopifyCredentials.shopDomain, shopDomain)
      )
    );
}

/**
 * Store a refreshed token only if the row still holds `usedRefreshToken`.
 * Returns false when another request refreshed first.
 */
async function saveRefreshedToken(
  database: Database,
  apiKey: string,
  shopDomain: string,
  usedRefreshToken: string,
  token: OfflineToken,
  nowMilliseconds: number
): Promise<boolean> {
  const result = await database
    .update(shopifyCredentials)
    .set({
      accessToken: token.accessToken,
      accessTokenExpiresAt:
        token.accessTokenExpiresAt === null
          ? null
          : new Date(token.accessTokenExpiresAt),
      refreshToken: token.refreshToken,
      refreshTokenExpiresAt:
        token.refreshTokenExpiresAt === null
          ? null
          : new Date(token.refreshTokenExpiresAt),
      ...(token.scope === null ? {} : { scope: token.scope }),
      updatedAt: new Date(nowMilliseconds),
    })
    .where(
      and(
        eq(shopifyCredentials.apiKey, apiKey),
        eq(shopifyCredentials.shopDomain, shopDomain),
        eq(shopifyCredentials.refreshToken, usedRefreshToken)
      )
    )
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export type ShopAccess = { shopDomain: string; accessToken: string };

/** HTTP statuses with which Shopify says a token or refresh token is dead. */
const REJECTED_TOKEN_STATUSES = new Set([400, 401, 403]);

/**
 * The Admin API domain and a usable access token for a shop, refreshed when
 * the stored one is about to expire.
 */
export async function accessForShop(
  env: Env,
  database: Database,
  shopId: string,
  nowMilliseconds: number = Date.now()
): Promise<ShopAccess> {
  const appCredentials = shopifyAppConfigOf(env);
  if (!appCredentials) {
    throw new Error(
      "SHOPIFY_API_SECRET is not set in this environment; the Admin API cannot be reached"
    );
  }
  const stored = await findCredentialsByShopId(
    database,
    appCredentials.apiKey,
    shopId
  );
  if (!stored) throw new MissingShopCredentialsError(shopId);
  if (isTokenFresh(stored, nowMilliseconds)) {
    return { shopDomain: stored.shopDomain, accessToken: stored.accessToken };
  }
  if (!stored.refreshToken) {
    await deleteCredentials(database, appCredentials.apiKey, stored.shopDomain);
    throw new MissingShopCredentialsError(shopId);
  }

  let refreshed: OfflineToken;
  try {
    refreshed = await refreshOfflineToken(
      appCredentials,
      stored.shopDomain,
      stored.refreshToken
    );
  } catch (error) {
    // Another request may have refreshed first and made this refresh token
    // stale; its token is then in the table.
    const current = await findCredentialsByShopId(
      database,
      appCredentials.apiKey,
      shopId
    );
    if (
      current &&
      current.refreshToken !== stored.refreshToken &&
      isTokenFresh(current, nowMilliseconds)
    ) {
      return {
        shopDomain: current.shopDomain,
        accessToken: current.accessToken,
      };
    }
    if (
      error instanceof ShopifyTokenError &&
      REJECTED_TOKEN_STATUSES.has(error.status)
    ) {
      // Revoked (uninstall) or expired: forget it, so the next app open
      // exchanges a new one.
      await deleteCredentials(
        database,
        appCredentials.apiKey,
        stored.shopDomain
      );
      throw new MissingShopCredentialsError(shopId);
    }
    throw error;
  }

  const saved = await saveRefreshedToken(
    database,
    appCredentials.apiKey,
    stored.shopDomain,
    stored.refreshToken,
    refreshed,
    nowMilliseconds
  );
  if (!saved) {
    const current = await findCredentialsByShopId(
      database,
      appCredentials.apiKey,
      shopId
    );
    if (current) {
      return {
        shopDomain: current.shopDomain,
        accessToken: current.accessToken,
      };
    }
  }
  return { shopDomain: stored.shopDomain, accessToken: refreshed.accessToken };
}
