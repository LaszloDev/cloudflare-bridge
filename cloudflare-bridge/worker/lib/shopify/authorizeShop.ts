// First contact of a shop with this environment: what the previous
// platform's install flow did. On the first verified session token the
// Worker exchanges it for an offline token, reads the shop from the Admin API
// and creates the `shopify_shop` row. Later calls find the stored token and
// only return the shop id.

import type { Database } from "../../db/client";
import { adminGraphql } from "./adminClient";
import {
  canStillAuthorize,
  findCredentialsByDomain,
  saveOfflineToken,
  type ShopAccess,
} from "./credentials";
import type { ShopifyAppConfig } from "./shopifyApi";
import { exchangeSessionToken } from "./tokenExchange";

const SHOP_QUERY = `#graphql
  query AuthorizeShop {
    shop {
      id
      name
      email
      contactEmail
      myshopifyDomain
      primaryDomain { host }
      currencyCode
      ianaTimezone
      plan { displayName }
    }
  }
`;

type ShopQueryResult = {
  shop: {
    id: string;
    name: string;
    email: string | null;
    contactEmail: string | null;
    myshopifyDomain: string;
    primaryDomain: { host: string } | null;
    currencyCode: string | null;
    ianaTimezone: string | null;
    plan: { displayName: string | null } | null;
  };
};

export type ShopRecordWriter = (shop: Record<string, unknown>) => Promise<void>;

export type AuthorizedShop = { shopId: string; shopDomain: string };

const numericIdOf = (gid: string): string => {
  const numericId = gid.split("/").pop();
  if (!numericId || !/^\d+$/.test(numericId)) {
    throw new Error(`Unexpected Shopify shop id "${gid}"`);
  }
  return numericId;
};

/**
 * Make sure this environment holds an offline token and a shop row for the
 * shop of a verified session token. `writeShop` stores the shop record (the
 * caller passes `api.internal.shopifyShop.upsert`).
 */
export async function authorizeShop(options: {
  database: Database;
  appCredentials: ShopifyAppConfig;
  shopDomain: string;
  sessionToken: string;
  writeShop: ShopRecordWriter;
}): Promise<AuthorizedShop> {
  const { database, appCredentials, shopDomain } = options;
  const stored = await findCredentialsByDomain(
    database,
    appCredentials.apiKey,
    shopDomain
  );
  // Stored credentials that can no longer produce a token (refresh token
  // expired, or none) are replaced by a fresh exchange, as on a first visit.
  // A token Shopify revoked (uninstall, reinstall) is deleted where it fails
  // (credentials.ts, adminClient.ts), so the next visit lands here too.
  if (stored && canStillAuthorize(stored)) {
    return { shopId: stored.shopId, shopDomain };
  }

  const token = await exchangeSessionToken(
    appCredentials,
    shopDomain,
    options.sessionToken
  );
  const access: ShopAccess = { shopDomain, accessToken: token.accessToken };
  const { shop } = await adminGraphql<ShopQueryResult>(
    access,
    appCredentials,
    SHOP_QUERY
  );
  const shopId = numericIdOf(shop.id);

  await options.writeShop({
    id: shopId,
    name: shop.name,
    email: shop.email,
    customerEmail: shop.contactEmail,
    myshopifyDomain: shop.myshopifyDomain,
    domain: shop.primaryDomain?.host ?? null,
    currency: shop.currencyCode,
    ianaTimezone: shop.ianaTimezone,
    planDisplayName: shop.plan?.displayName ?? null,
    installedViaApiKey: appCredentials.apiKey,
    grantedScopes: token.scope ? token.scope.split(",") : [],
    state: { created: "installed" },
  });
  // The token is saved last: a failed shop write leaves no credentials
  // behind, so the next request runs this whole flow again.
  await saveOfflineToken(
    database,
    appCredentials.apiKey,
    { shopDomain, shopId },
    token
  );
  return { shopId, shopDomain };
}
