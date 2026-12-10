// Shopify OAuth calls through Shopify's library: token exchange (session
// token → expiring offline token) and refresh (refresh token → new offline
// token). The app uses managed installation, so there is no OAuth redirect.
//
// Offline tokens are requested as expiring: Shopify rejects non-expiring
// offline tokens of public apps from 2027-01-01. An expiring token lives one
// hour; its refresh token lives up to 90 days and is replaced on every
// refresh.

import {
  HttpResponseError,
  RequestedTokenType,
  type Session,
} from "@shopify/shopify-api";

import { shopifyFor, type ShopifyAppConfig } from "./shopifyApi";

export type OfflineToken = {
  accessToken: string;
  /** Epoch ms; null for a token without expiry. */
  accessTokenExpiresAt: number | null;
  refreshToken: string | null;
  refreshTokenExpiresAt: number | null;
  scope: string | null;
};

export class ShopifyTokenError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ShopifyTokenError";
  }
}

const offlineTokenOf = (session: Session): OfflineToken => {
  if (!session.accessToken) {
    throw new ShopifyTokenError("Shopify returned no access token", 502);
  }
  return {
    accessToken: session.accessToken,
    accessTokenExpiresAt: session.expires ? session.expires.getTime() : null,
    refreshToken: session.refreshToken ?? null,
    refreshTokenExpiresAt: session.refreshTokenExpires
      ? session.refreshTokenExpires.getTime()
      : null,
    scope: session.scope ?? null,
  };
};

/** The library's HTTP errors as ShopifyTokenError, with the status kept. */
const asTokenError = (error: unknown): unknown =>
  error instanceof HttpResponseError
    ? new ShopifyTokenError(
        `Shopify token request failed with HTTP ${error.response.code}`,
        error.response.code
      )
    : error;

/** Exchange a verified session token for an expiring offline token. */
export async function exchangeSessionToken(
  config: ShopifyAppConfig,
  shopDomain: string,
  sessionToken: string
): Promise<OfflineToken> {
  try {
    const { session } = await shopifyFor(config).auth.tokenExchange({
      shop: shopDomain,
      sessionToken,
      requestedTokenType: RequestedTokenType.OfflineAccessToken,
      expiring: true,
    });
    return offlineTokenOf(session);
  } catch (error) {
    throw asTokenError(error);
  }
}

/** Trade a refresh token for a new offline token and refresh token. */
export async function refreshOfflineToken(
  config: ShopifyAppConfig,
  shopDomain: string,
  refreshToken: string
): Promise<OfflineToken> {
  try {
    const { session } = await shopifyFor(config).auth.refreshToken({
      shop: shopDomain,
      refreshToken,
    });
    return offlineTokenOf(session);
  } catch (error) {
    throw asTokenError(error);
  }
}
