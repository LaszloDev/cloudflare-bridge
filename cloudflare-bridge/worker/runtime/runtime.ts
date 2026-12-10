// Builds the runtime and a request scope. One runtime per Worker invocation;
// one scope per request, webhook or job.

import { openDatabase } from "../db/client";
import { createAdminClientFactory } from "../lib/shopify/adminClient";
import * as schema from "bridge-app/db/schema";
import { emailsOf } from "../lib/email/sendMail";
import type { ActionRegistry } from "./actions";
import { SYNC_SOURCES } from "../lib/shopify/sync/sources";
import { createApi } from "./api";
import { createConnections, type ShopifyClientFactory } from "./connections";
import { createLogger } from "./logger";
import { buildMetadata, type Metadata } from "./metadata";
import type { Runtime, RuntimeScope, Session } from "./scope";

let cachedMetadata: Metadata | undefined;

/** Model metadata, built once per isolate from the Drizzle schema. */
export const getMetadata = (): Metadata =>
  (cachedMetadata ??= buildMetadata(schema));

export type RuntimeOptions = {
  registry: ActionRegistry;
  shopifyClientFactory?: ShopifyClientFactory;
};

export const createRuntime = (env: Env, options: RuntimeOptions): Runtime => {
  const database = openDatabase(env);
  return {
    env,
    database,
    metadata: getMetadata(),
    registry: options.registry,
    shopifyClientFactory:
      options.shopifyClientFactory ?? createAdminClientFactory(env, database),
  };
};

export type ScopeOptions = {
  /** The signed-in shop, for requests from the admin app. */
  shopId?: string;
  /** Shopify staff member id of the request. */
  userId?: string;
  /**
   * "agent" when the request presented AGENT_API_KEY instead of a staff
   * member's session (cloudflare-bridge/worker/http/agentApiKey.ts).
   */
  actor?: "agent";
  request?: Request;
  /**
   * The shop of a verified App Proxy request: `connections.shopify.current`
   * talks to it, but no one is signed in (there is no session).
   */
  proxyShopId?: string;
  appProxy?: { loggedInCustomerId: string | undefined };
};

const createSession = (
  shopId: string,
  userId: string | undefined,
  actor: "agent" | undefined
): Session => ({
  get: (key: string) =>
    key === "shop" ? shopId : key === "actor" ? actor : undefined,
  shopId,
  userId,
});

export function createScope(
  runtime: Runtime,
  options: ScopeOptions = {}
): RuntimeScope {
  const scope: RuntimeScope = {
    runtime,
    api: undefined,
    logger: createLogger(),
    session: options.shopId
      ? createSession(options.shopId, options.userId, options.actor)
      : null,
    connections: createConnections({
      clientFactory: runtime.shopifyClientFactory,
      shopId: options.shopId ?? options.proxyShopId,
      signedIn: options.shopId !== undefined || options.userId !== undefined,
      userId: options.userId,
      appProxy: options.appProxy,
      apiKey: runtime.env.SHOPIFY_API_KEY,
      enabledModels: SYNC_SOURCES.map((source) => ({
        apiIdentifier: source.model,
        syncOnly: source.syncOnly,
      })),
    }),
    request: options.request,
    // The address of the request; in a job, the deployment's own (`APP_URL`).
    currentAppUrl: options.request
      ? `${new URL(options.request.url).origin}/`
      : runtime.env.APP_URL
        ? `${runtime.env.APP_URL.replace(/\/+$/, "")}/`
        : "",
    emails: emailsOf(runtime.env, {
      database: runtime.database,
      userId: options.userId,
    }),
  };
  scope.api = createApi(scope);
  return scope;
}
