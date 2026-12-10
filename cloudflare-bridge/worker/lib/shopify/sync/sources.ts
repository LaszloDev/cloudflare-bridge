// Where the sync from Shopify reads each model. A source lists the records of
// one model that changed since a given time, page by page, as the records to
// write.
//
// Most sources read the REST Admin API: it answers in the shape webhooks
// deliver, so a synced record takes the same path as a delivered one
// (readRecord.ts) and the two cannot drift apart. Shopify calls the REST API
// legacy; when a list is removed from it, its source moves to GraphQL, as the
// two sources at the end of this file already are.
//
// Models that are not listed here are synced with the model that owns them:
// an order brings its line items, fulfillments and refunds, a product its
// variants and media.

import { modelMetadata } from "../../../runtime/metadata";
import type { RuntimeScope } from "../../../runtime/scope";
import {
  shopifyCollectionResource,
  shopifyCustomerResource,
  shopifyDraftOrderResource,
  shopifyOrderResource,
  shopifyOrderTransactionResource,
  shopifyProductResource,
  shopifyShopResource,
  type ShopifyResource,
} from "../catalog";
import {
  FILE_NODE_FIELDS,
  fileRecordOf,
  type FileNode,
} from "../catalog/fetchOnWebhook";
import { fetchFulfillmentOrder } from "../webhooks/fulfillmentOrders";
import {
  mapPayload,
  numericIdOf,
  type MappedRecord,
  type Payload,
} from "../webhooks/mapPayload";
import { adminApiOf, readRecord } from "../webhooks/readRecord";

export type SyncPage = {
  /**
   * Reads the records of one entry of the page. Called one entry at a time,
   * so a page that is continued in a new job reads only what is left.
   */
  entries: (() => Promise<MappedRecord[]>)[];
  /** Undefined after the last page. */
  nextCursor: string | undefined;
};

export type SyncSource = {
  model: string;
  /**
   * True for a model no webhook reports: only a sync keeps it current. The
   * previous platform's nightly sync covered exactly these.
   */
  syncOnly: boolean;
  readPage(
    scope: RuntimeScope,
    shopId: string,
    since: Date | undefined,
    cursor: string | undefined
  ): Promise<SyncPage>;
};

type RestList = {
  /** For example `orders.json`. */
  path: string;
  /** The key of the list in the response body. */
  bodyKey: string;
  query?: Record<string, string>;
};

const clientOf = (scope: RuntimeScope) =>
  adminApiOf(scope.connections.shopify.current!);

/**
 * A source that reads one or more REST lists one after the other. The cursor
 * is the list's index and Shopify's `page_info` of the page to read.
 */
const restSource = (definition: {
  model: string;
  resource: ShopifyResource;
  lists: RestList[];
  pageSize: number;
  /** More records that come with one entry (an order's transactions). */
  alongside?: (
    scope: RuntimeScope,
    shopId: string,
    payload: Payload
  ) => Promise<MappedRecord[]>;
}): SyncSource => ({
  model: definition.model,
  syncOnly: false,
  async readPage(scope, shopId, since, cursor) {
    const separator = cursor?.indexOf(":") ?? -1;
    const listIndex = cursor ? Number(cursor.slice(0, separator)) : 0;
    const pageInfo = cursor ? cursor.slice(separator + 1) : "";
    const list = definition.lists[listIndex]!;
    // A request that carries `page_info` may carry nothing but `limit`: the
    // cursor remembers the filters of the first request.
    const query: Record<string, string> = pageInfo
      ? { limit: String(definition.pageSize), page_info: pageInfo }
      : {
          limit: String(definition.pageSize),
          ...list.query,
          ...(since ? { updated_at_min: since.toISOString() } : {}),
        };
    const response = await clientOf(scope).restGet<Record<string, Payload[]>>(
      list.path,
      query
    );
    const nextCursor = response.nextPageInfo
      ? `${listIndex}:${response.nextPageInfo}`
      : listIndex + 1 < definition.lists.length
        ? `${listIndex + 1}:`
        : undefined;
    return {
      nextCursor,
      entries: (response.body[list.bodyKey] ?? []).map(
        (payload) => async () => {
          const record = await readRecord(
            scope,
            shopId,
            definition.resource,
            payload
          );
          if (!record) return [];
          const alongside = definition.alongside
            ? await definition.alongside(scope, shopId, payload)
            : [];
          return [record, ...alongside];
        }
      ),
    };
  },
});

/** An order's transactions, which its payload does not carry. */
const orderTransactions = async (
  scope: RuntimeScope,
  shopId: string,
  order: Payload
): Promise<MappedRecord[]> => {
  const orderId = numericIdOf(order.id);
  if (!orderId) return [];
  const response = await clientOf(scope).restGet<{ transactions: Payload[] }>(
    `orders/${orderId}/transactions.json`
  );
  const context = { metadata: scope.runtime.metadata, shopId };
  return response.body.transactions.flatMap((transaction) => {
    const record = mapPayload(
      context,
      shopifyOrderTransactionResource,
      transaction
    );
    return record ? [record] : [];
  });
};

/** The shop itself: one record, whatever `since` is. */
const shopSource: SyncSource = {
  model: "shopifyShop",
  syncOnly: false,
  async readPage(scope, shopId) {
    const response = await clientOf(scope).restGet<{ shop: Payload }>(
      "shop.json"
    );
    return {
      nextCursor: undefined,
      entries: [
        async () => {
          const record = await readRecord(
            scope,
            shopId,
            shopifyShopResource,
            response.body.shop
          );
          return record ? [record] : [];
        },
      ],
    };
  },
};

type IdConnection<Node> = {
  nodes: Node[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

const updatedSince = (since: Date | undefined): string | null =>
  since ? `updated_at:>='${since.toISOString()}'` : null;

const FULFILLMENT_ORDER_PAGE_SIZE = 10;

/**
 * Fulfillment orders have no REST list of their own; they are read from the
 * GraphQL API, as their webhooks are.
 */
const fulfillmentOrderSource: SyncSource = {
  model: "shopifyFulfillmentOrder",
  syncOnly: false,
  async readPage(scope, shopId, since, cursor) {
    const client = scope.connections.shopify.current!;
    const data = await client.graphql<{
      fulfillmentOrders: IdConnection<{ id: string }>;
    }>(
      `query FulfillmentOrdersToSync($after: String, $query: String) {
        fulfillmentOrders(
          first: ${FULFILLMENT_ORDER_PAGE_SIZE}
          after: $after
          includeClosed: true
          query: $query
        ) {
          nodes { id }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after: cursor ?? null, query: updatedSince(since) }
    );
    const { nodes, pageInfo } = data.fulfillmentOrders;
    return {
      nextCursor: pageInfo.hasNextPage
        ? (pageInfo.endCursor ?? undefined)
        : undefined,
      entries: nodes.map((node) => async () => {
        const fulfillmentOrderId = numericIdOf(node.id);
        const record = fulfillmentOrderId
          ? await fetchFulfillmentOrder(client, shopId, fulfillmentOrderId)
          : undefined;
        return record ? [record] : [];
      }),
    };
  },
};

const FILE_PAGE_SIZE = 50;

/** The shop's files. No webhook reports a file, so only a sync updates them. */
const fileSource: SyncSource = {
  model: "shopifyFile",
  syncOnly: true,
  async readPage(scope, shopId, since, cursor) {
    const data = await scope.connections.shopify.current!.graphql<{
      files: IdConnection<FileNode>;
    }>(
      `query FilesToSync($after: String, $query: String) {
        files(first: ${FILE_PAGE_SIZE}, after: $after, query: $query) {
          nodes { ${FILE_NODE_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after: cursor ?? null, query: updatedSince(since) }
    );
    const model = modelMetadata(scope.runtime.metadata, "shopifyFile");
    const columnToField = new Map(
      [...model.stored.values()].map((field) => [field.column.name, field.name])
    );
    const { nodes, pageInfo } = data.files;
    return {
      nextCursor: pageInfo.hasNextPage
        ? (pageInfo.endCursor ?? undefined)
        : undefined,
      entries: nodes.map((node) => async () => {
        const file = fileRecordOf(node);
        if (!file) return [];
        const fields: Record<string, unknown> = { shopId };
        for (const [column, value] of Object.entries(file.columns)) {
          const fieldName = columnToField.get(column);
          if (fieldName && value !== undefined) fields[fieldName] = value;
        }
        const updatedAt = file.columns.shopify_updated_at;
        return [
          {
            model: "shopifyFile",
            id: file.id,
            fields,
            shopifyUpdatedAt:
              typeof updatedAt === "string" ? new Date(updatedAt) : undefined,
            children: [],
            linked: [],
          },
        ];
      }),
    };
  },
};

/**
 * Every model a sync can be asked for, in the order a full sync reads them:
 * what others link to comes first.
 */
export const SYNC_SOURCES: readonly SyncSource[] = [
  shopSource,
  fileSource,
  restSource({
    model: "shopifyProduct",
    resource: shopifyProductResource,
    lists: [{ path: "products.json", bodyKey: "products" }],
    // Small: each variant costs a lookup of its media.
    pageSize: 3,
  }),
  restSource({
    model: "shopifyCollection",
    resource: shopifyCollectionResource,
    lists: [
      { path: "custom_collections.json", bodyKey: "custom_collections" },
      { path: "smart_collections.json", bodyKey: "smart_collections" },
    ],
    pageSize: 5,
  }),
  restSource({
    model: "shopifyCustomer",
    resource: shopifyCustomerResource,
    lists: [{ path: "customers.json", bodyKey: "customers" }],
    pageSize: 20,
  }),
  restSource({
    model: "shopifyOrder",
    resource: shopifyOrderResource,
    lists: [
      { path: "orders.json", bodyKey: "orders", query: { status: "any" } },
    ],
    pageSize: 5,
    alongside: orderTransactions,
  }),
  restSource({
    model: "shopifyDraftOrder",
    resource: shopifyDraftOrderResource,
    lists: [{ path: "draft_orders.json", bodyKey: "draft_orders" }],
    pageSize: 10,
  }),
  fulfillmentOrderSource,
];

export const syncSourceOf = (model: string): SyncSource | undefined =>
  SYNC_SOURCES.find((source) => source.model === model);
