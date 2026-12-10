// One Shopify resource, from its payload to the records to write: the payload
// is mapped by column name and completed with what only the Admin API has.
// Webhook deliveries and the sync from Shopify both come through here, so a
// record is written the same way whichever route brought it.

import type { ShopifyClient } from "../../../runtime/connections";
import type { RuntimeScope } from "../../../runtime/scope";
import type { AdminApi, ShopifyResource } from "../catalog";
import {
  mapPayload,
  mergeFetchedValues,
  numericIdOf,
  type MappedRecord,
  type Payload,
} from "./mapPayload";

export const adminApiOf = (client: ShopifyClient): AdminApi => ({
  graphql: (query, variables) => client.graphql(query, variables),
  restGet: (path, query) => {
    if (!client.restGet) {
      throw new Error("This Shopify client cannot read the REST Admin API");
    }
    return client.restGet(path, query);
  },
});

/**
 * The records of one payload. Undefined when the payload has no id.
 *
 * Fields no payload carries are read from the Admin API, as the previous
 * platform did for the fields it marked "fetch on webhook".
 */
export async function readRecord(
  scope: RuntimeScope,
  shopId: string,
  resource: ShopifyResource,
  payload: Payload
): Promise<MappedRecord | undefined> {
  const id = numericIdOf(payload.id);
  if (id === undefined) return undefined;
  const context = { metadata: scope.runtime.metadata, shopId };

  const fetched = resource.fetchOnWebhook
    ? await resource.fetchOnWebhook(
        adminApiOf(scope.connections.shopify.current!),
        id,
        payload
      )
    : undefined;
  const record = mapPayload(
    context,
    resource,
    fetched?.payload ? { ...payload, ...fetched.payload } : payload
  );
  if (!record || !fetched) return record;

  // A list read in full is complete, however long it is.
  for (const payloadKey of Object.keys(fetched.payload ?? {})) {
    const child = resource.children?.find(
      (candidate) => candidate.payloadKey === payloadKey
    );
    const group = record.children.find(
      (candidate) => candidate.model === child?.resource.model
    );
    if (child && group) group.complete = child.complete;
  }
  mergeFetchedValues(context, record, fetched);
  return record;
}
