// The request scope: everything one request, webhook or job works with. It is
// carried in AsyncLocalStorage so code that imports `api` or `logger` at
// module level (as the lib helpers do) reaches the right request's objects.

import { AsyncLocalStorage } from "node:async_hooks";

import type { Database } from "../db/client";
import type { Emails } from "../lib/email/sendMail";
import type { ActionRegistry } from "./actions";
import type { Connections, ShopifyClientFactory } from "./connections";
import { fileUrlSignerOf } from "./files";
import type { Logger } from "./logger";
import type { Metadata } from "./metadata";

/** Long-lived pieces, shared by every scope of one Worker invocation. */
export type Runtime = {
  env: Env;
  database: Database;
  metadata: Metadata;
  registry: ActionRegistry;
  shopifyClientFactory: ShopifyClientFactory;
};

/** The signed-in shop of a request; null for webhooks, jobs and cron. */
export type Session = {
  /**
   * "shop": the shop id. "actor": "agent" for a request that presented
   * AGENT_API_KEY, otherwise undefined.
   */
  get(key: string): string | undefined;
  shopId: string | undefined;
  /** Shopify staff member id, when the request carried one. */
  userId: string | undefined;
};

export type RuntimeScope = {
  runtime: Runtime;
  // The api object is built from the scope itself; typed loosely because its
  // members are created from the model metadata at run time.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any;
  logger: Logger;
  session: Session | null;
  connections: Connections;
  request: Request | undefined;
  currentAppUrl: string;
  emails: Emails;
};

const storage = new AsyncLocalStorage<RuntimeScope>();

export const runInScope = <Result>(
  scope: RuntimeScope,
  callback: () => Promise<Result>
): Promise<Result> => storage.run(scope, callback);

export const currentScope = (): RuntimeScope => {
  const scope = storage.getStore();
  if (!scope) {
    throw new Error(
      "No request scope: this code must run inside a request, job or test scope"
    );
  }
  return scope;
};

export const executorOf = (scope: RuntimeScope) => ({
  database: scope.runtime.database,
  metadata: scope.runtime.metadata,
  fileUrls: fileUrlSignerOf(scope.runtime.env, scope.currentAppUrl),
});

/** Reads file values as stored, without a `url` (cloudflare-bridge/worker/runtime/files.ts). */
export const storedValueExecutorOf = (scope: RuntimeScope) => ({
  database: scope.runtime.database,
  metadata: scope.runtime.metadata,
});
