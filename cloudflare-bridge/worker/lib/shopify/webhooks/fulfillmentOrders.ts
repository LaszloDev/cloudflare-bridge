// Fulfillment order webhooks carry only ids and a status, in a different
// shape per topic. Each fulfillment order a delivery names is read from the
// Admin API and written from that answer, with the records it owns: line
// items, destination, delivery method, holds and merchant requests.

import type { ShopifyClient } from "../../../runtime/connections";
import type { RecordData } from "../../../runtime/record";
import { numericIdOf, type MappedRecord } from "./mapPayload";

const FULFILLMENT_ORDER_GID = /gid:\/\/shopify\/FulfillmentOrder\/\d+/g;

/**
 * Every fulfillment order id a payload mentions, at any depth. Shopify's
 * payload text escapes slashes (`gid:\/\/shopify\/FulfillmentOrder\/1`), so
 * they are unescaped before matching.
 */
export const fulfillmentOrderIdsIn = (payloadText: string): string[] => [
  ...new Set([
    ...(
      payloadText.replace(/\\\//g, "/").match(FULFILLMENT_ORDER_GID) ?? []
    ).map((gid) => numericIdOf(gid)!),
    // `fulfillment_orders/merged` names the merged fulfillment orders by bare
    // numeric id in `merge_intents[].fulfillment_order_id`.
    ...Array.from(
      payloadText.matchAll(/"fulfillment_order_id"\s*:\s*"?(\d+)"?/g),
      (match) => match[1]!
    ),
  ]),
];

const MONEY_BAG = `shopMoney { amount currencyCode } presentmentMoney { amount currencyCode }`;

/** Line items and merchant requests read per fulfillment order. */
const CONNECTION_PAGE_SIZE = 250;

export const FULFILLMENT_ORDER_QUERY = `#graphql
  query FulfillmentOrderForMirror($id: ID!) {
    fulfillmentOrder(id: $id) {
      id
      status
      order { id }
      destination {
        id address1 address2 city company countryCode email firstName lastName
        phone province zip
      }
      deliveryMethod {
        id methodType presentedName serviceCode sourceReference
        minDeliveryDateTime maxDeliveryDateTime
        additionalInformation { instructions phone }
        brandedPromise { handle name }
      }
      fulfillmentHolds {
        id displayReason handle heldByRequestingApp reason reasonNotes
      }
      merchantRequests(first: ${CONNECTION_PAGE_SIZE}) {
        nodes { id kind message requestOptions responseData sentAt }
        pageInfo { hasNextPage }
      }
      lineItems(first: ${CONNECTION_PAGE_SIZE}) {
        nodes {
          id totalQuantity remainingQuantity requiresShipping productTitle sku
          variantTitle vendor
          image { id url width height altText }
          weight { unit value }
          warnings { description title }
          financialSummaries {
            quantity
            originalUnitPriceSet { ${MONEY_BAG} }
            approximateDiscountedUnitPriceSet { ${MONEY_BAG} }
            discountAllocations {
              approximateAllocatedAmountPerItem { ${MONEY_BAG} }
              discountApplication { allocationMethod targetSelection targetType }
            }
          }
          lineItem { id }
          variant { id }
        }
        pageInfo { hasNextPage }
      }
    }
  }
`;

type Node = Record<string, unknown>;
type Connection = { nodes: Node[]; pageInfo: { hasNextPage: boolean } };

type FulfillmentOrderNode = {
  id: string;
  status: string;
  order: { id: string } | null;
  destination: Node | null;
  deliveryMethod: Node | null;
  fulfillmentHolds: Node[];
  merchantRequests: Connection;
  lineItems: Connection;
};

const linkedIdOf = (node: unknown): string | null =>
  numericIdOf((node as { id?: unknown } | null)?.id) ?? null;

const child = (
  model: string,
  node: Node,
  fields: RecordData
): MappedRecord | undefined => {
  const id = numericIdOf(node.id);
  return id === undefined
    ? undefined
    : {
        model,
        id,
        fields,
        shopifyUpdatedAt: undefined,
        children: [],
        linked: [],
      };
};

const present = (records: (MappedRecord | undefined)[]): MappedRecord[] =>
  records.filter((record): record is MappedRecord => record !== undefined);

/** The mirror records of one fulfillment order as the Admin API returns it. */
export function mapFulfillmentOrder(
  node: FulfillmentOrderNode,
  shopId: string
): MappedRecord {
  const id = numericIdOf(node.id)!;
  const owned = { fulfillmentOrderId: id, shopId };

  const lineItems = node.lineItems.nodes.map((lineItem) =>
    child("shopifyFulfillmentOrderLineItem", lineItem, {
      ...owned,
      financialSummaries: lineItem.financialSummaries,
      image: lineItem.image,
      orderLineItemId: linkedIdOf(lineItem.lineItem),
      productTitle: lineItem.productTitle,
      quantity: lineItem.totalQuantity,
      remainingQuantity: lineItem.remainingQuantity,
      requiresShipping: lineItem.requiresShipping,
      sku: lineItem.sku,
      variantId: linkedIdOf(lineItem.variant),
      variantTitle: lineItem.variantTitle,
      vendor: lineItem.vendor,
      warnings: lineItem.warnings,
      weight: lineItem.weight,
    })
  );

  const destination = node.destination
    ? child("shopifyFulfillmentOrderDestination", node.destination, {
        ...owned,
        address1: node.destination.address1,
        address2: node.destination.address2,
        city: node.destination.city,
        company: node.destination.company,
        countryCode: node.destination.countryCode,
        email: node.destination.email,
        firstName: node.destination.firstName,
        lastName: node.destination.lastName,
        phone: node.destination.phone,
        province: node.destination.province,
        zip: node.destination.zip,
      })
    : undefined;

  const deliveryMethod = node.deliveryMethod
    ? child("shopifyDeliveryMethod", node.deliveryMethod, {
        ...owned,
        additionalInformation: node.deliveryMethod.additionalInformation,
        brandedPromise: node.deliveryMethod.brandedPromise,
        maxDeliveryDatetime: node.deliveryMethod.maxDeliveryDateTime,
        methodType: node.deliveryMethod.methodType,
        minDeliveryDatetime: node.deliveryMethod.minDeliveryDateTime,
        presentedName: node.deliveryMethod.presentedName,
        serviceCode: node.deliveryMethod.serviceCode,
        sourceReference: node.deliveryMethod.sourceReference,
      })
    : undefined;

  const holds = node.fulfillmentHolds.map((hold) =>
    child("shopifyFulfillmentHold", hold, {
      ...owned,
      displayReason: hold.displayReason,
      handle: hold.handle,
      heldByRequestingApp: hold.heldByRequestingApp,
      reason: hold.reason,
      reasonNotes: hold.reasonNotes,
    })
  );

  const merchantRequests = node.merchantRequests.nodes.map((request) =>
    child("shopifyFulfillmentOrderMerchantRequest", request, {
      ...owned,
      kind: request.kind,
      message: request.message,
      requestOptions: request.requestOptions,
      responseData: request.responseData,
      sentAt: request.sentAt,
    })
  );

  const owns = (model: string, records: MappedRecord[], complete = true) => ({
    model,
    parentIdField: "fulfillmentOrderId",
    complete,
    records,
  });

  return {
    model: "shopifyFulfillmentOrder",
    id,
    fields: {
      status: node.status,
      orderId: linkedIdOf(node.order),
      shopId,
    },
    shopifyUpdatedAt: undefined,
    linked: [],
    children: [
      owns(
        "shopifyFulfillmentOrderLineItem",
        present(lineItems),
        !node.lineItems.pageInfo.hasNextPage
      ),
      owns("shopifyFulfillmentOrderDestination", present([destination])),
      owns("shopifyDeliveryMethod", present([deliveryMethod])),
      owns("shopifyFulfillmentHold", present(holds)),
      owns(
        "shopifyFulfillmentOrderMerchantRequest",
        present(merchantRequests),
        !node.merchantRequests.pageInfo.hasNextPage
      ),
    ],
  };
}

/**
 * Read one fulfillment order from the Admin API. Undefined when Shopify no
 * longer has it (a merge removes the merged-away orders).
 */
export async function fetchFulfillmentOrder(
  client: ShopifyClient,
  shopId: string,
  fulfillmentOrderId: string
): Promise<MappedRecord | undefined> {
  const data = await client.graphql<{
    fulfillmentOrder: FulfillmentOrderNode | null;
  }>(FULFILLMENT_ORDER_QUERY, {
    id: `gid://shopify/FulfillmentOrder/${fulfillmentOrderId}`,
  });
  return data.fulfillmentOrder
    ? mapFulfillmentOrder(data.fulfillmentOrder, shopId)
    : undefined;
}

/** Fulfillment orders read per order. */
const ORDER_FULFILLMENT_ORDER_PAGE_SIZE = 50;

/**
 * Every fulfillment order of an order, as the Admin API has them now. A
 * fulfillment changes the fulfillment orders it draws from (remaining
 * quantities, status), and no fulfillment order topic reports that.
 */
export async function fetchFulfillmentOrdersOfOrder(
  client: ShopifyClient,
  shopId: string,
  orderId: string
): Promise<MappedRecord[]> {
  const data = await client.graphql<{
    order: { fulfillmentOrders: { nodes: { id: string }[] } } | null;
  }>(
    `query FulfillmentOrdersOfOrder($id: ID!) {
      order(id: $id) {
        fulfillmentOrders(first: ${ORDER_FULFILLMENT_ORDER_PAGE_SIZE}) {
          nodes { id }
        }
      }
    }`,
    { id: `gid://shopify/Order/${orderId}` }
  );
  const records: MappedRecord[] = [];
  for (const node of data.order?.fulfillmentOrders.nodes ?? []) {
    const fulfillmentOrderId = numericIdOf(node.id);
    if (!fulfillmentOrderId) continue;
    const record = await fetchFulfillmentOrder(
      client,
      shopId,
      fulfillmentOrderId
    );
    if (record) records.push(record);
  }
  return records;
}
