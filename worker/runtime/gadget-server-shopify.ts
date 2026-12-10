// Stands in for "gadget-server/shopify".

import {
  installedShopIds,
  requestSync,
  startSync,
} from "../lib/shopify/sync/runSync";
import type { RecordData } from "./record";
import { currentScope } from "./scope";

export { preventCrossShopDataAccess } from "./shim";

/**
 * Called by the `run` action of `shopifySync` once the record is stored:
 * starts the sync the record describes.
 */
export const shopifySync = async (
  _params: unknown,
  record: RecordData
): Promise<void> => {
  await startSync(currentScope(), record);
};

/** Called by the `abort` action of `shopifySync`. */
export const abortSync = async (
  _params: unknown,
  record: RecordData
): Promise<void> => {
  // The sync's next job sees that the record no longer says "running" and
  // stops; the action that called this stores the record.
  record.state = { created: "errored" };
  record.errorMessage ??= "The sync was aborted";
};

/** Start a sync for every shop that has the app installed. */
export const globalShopifySync = async (options: {
  apiKeys?: string[];
  syncSince?: Date;
  models?: string[];
  force?: boolean;
}): Promise<void> => {
  const scope = currentScope();
  const apiKey = scope.runtime.env.SHOPIFY_API_KEY;
  if (!apiKey) return;
  for (const shopId of await installedShopIds(scope, apiKey)) {
    await requestSync(scope, {
      shopId,
      syncSince: options.syncSince,
      models: options.models,
      force: options.force,
    });
  }
};
