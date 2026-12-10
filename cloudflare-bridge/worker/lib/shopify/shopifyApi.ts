// Shopify's own library (@shopify/shopify-api) for the protocol work: session
// tokens, launch and app-proxy HMACs, token exchange, refresh, webhook
// validation and the Admin GraphQL client. The Worker keeps what the library
// leaves to the app: where tokens are stored, when to refresh, and what a
// signed-in shop may see.
//
// One configured instance per app client id, API version and secret: each
// Preview runs its own Shopify app.

import { bridgeConfig } from "bridge-app/bridge.config.mts";

import {
  LogSeverity,
  shopifyApi,
  type ApiVersion,
  type Shopify,
} from "@shopify/shopify-api";
import "@shopify/shopify-api/adapters/web-api";
import { setAbstractFetchFunc } from "@shopify/shopify-api/runtime";

// The adapter would keep the `fetch` it saw at start-up; reading the global
// on every call keeps outgoing requests observable in tests.
setAbstractFetchFunc((...fetchArguments: Parameters<typeof fetch>) =>
  fetch(...fetchArguments)
);

const instances = new Map<string, Shopify>();

export type ShopifyAppConfig = {
  apiKey: string;
  apiSecret: string;
  apiVersion: string;
};

export const shopifyAppConfigOf = (env: Env): ShopifyAppConfig | null =>
  env.SHOPIFY_API_KEY && env.SHOPIFY_API_SECRET
    ? {
        apiKey: env.SHOPIFY_API_KEY,
        apiSecret: env.SHOPIFY_API_SECRET,
        apiVersion: env.SHOPIFY_API_VERSION,
      }
    : null;

export function shopifyFor(config: ShopifyAppConfig): Shopify {
  const cacheKey = `${config.apiKey}:${config.apiVersion}:${config.apiSecret}`;
  let instance = instances.get(cacheKey);
  if (!instance) {
    instance = shopifyApi({
      apiKey: config.apiKey,
      apiSecretKey: config.apiSecret,
      apiVersion: config.apiVersion as ApiVersion,
      isEmbeddedApp: true,
      // Used by the library only to build OAuth redirect URLs, which this app
      // (managed installation, token exchange) never uses.
      hostName: `${bridgeConfig.workerName}.workers.dev`,
      scopes: [],
      // The library's messages can contain the token being checked; the
      // Worker logs failures itself (cloudflare-bridge/worker/http/errors.ts).
      logger: { level: LogSeverity.Error, log: async () => undefined },
    });
    instances.set(cacheKey, instance);
  }
  return instance;
}
