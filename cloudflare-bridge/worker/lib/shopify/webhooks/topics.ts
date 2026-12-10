// What each webhook topic does. Topics not listed here are stored and marked
// "skipped", so nothing is lost while their handling is still to be built.

import {
  shopifyCollectionResource,
  shopifyCustomerResource,
  shopifyDomainResource,
  shopifyDraftOrderResource,
  shopifyFulfillmentEventResource,
  shopifyFulfillmentResource,
  shopifyOrderResource,
  shopifyOrderTransactionResource,
  shopifyPaymentTermsResource,
  shopifyProductResource,
  shopifyRefundResource,
  shopifyShopResource,
  shopifyTenderTransactionResource,
  type ShopifyResource,
} from "../catalog";

export type TopicHandling =
  /** The payload is the resource: write it and run its create/update action. */
  | {
      kind: "upsert";
      resource: ShopifyResource;
      /**
       * Also read the fulfillment orders of the payload's order from the
       * Admin API: the change behind this topic changes them too.
       */
      withFulfillmentOrdersOfOrder?: true;
    }
  /** The payload names a deleted resource by id. */
  | { kind: "delete"; resource: ShopifyResource }
  /**
   * The payload only names fulfillment orders; their current state is read
   * from the Admin API.
   */
  | { kind: "fulfillmentOrders" }
  /** The shop removed the app. */
  | { kind: "uninstall" }
  /** A mandatory privacy request; recorded for follow-up. */
  | { kind: "compliance" };

const upsert = (resource: ShopifyResource): TopicHandling => ({
  kind: "upsert",
  resource,
});

const remove = (resource: ShopifyResource): TopicHandling => ({
  kind: "delete",
  resource,
});

const FULFILLMENT_ORDER_TOPICS = [
  "fulfillment_orders/order_routing_complete",
  "fulfillment_orders/fulfillment_request_submitted",
  "fulfillment_orders/fulfillment_request_accepted",
  "fulfillment_orders/fulfillment_request_rejected",
  "fulfillment_orders/placed_on_hold",
  "fulfillment_orders/cancellation_request_submitted",
  "fulfillment_orders/cancellation_request_accepted",
  "fulfillment_orders/cancellation_request_rejected",
  "fulfillment_orders/cancelled",
  "fulfillment_orders/fulfillment_service_failed_to_complete",
  "fulfillment_orders/moved",
  "fulfillment_orders/split",
  "fulfillment_orders/merged",
  "fulfillment_orders/hold_released",
  "fulfillment_orders/line_items_prepared_for_local_delivery",
  "fulfillment_orders/line_items_prepared_for_pickup",
  "fulfillment_orders/rescheduled",
  "fulfillment_orders/scheduled_fulfillment_order_ready",
] as const;

export const COMPLIANCE_TOPICS = [
  "customers/data_request",
  "customers/redact",
  "shop/redact",
] as const;

const TOPIC_HANDLING: Readonly<Record<string, TopicHandling>> = {
  "orders/create": upsert(shopifyOrderResource),
  "orders/updated": upsert(shopifyOrderResource),
  "orders/delete": remove(shopifyOrderResource),
  "draft_orders/create": upsert(shopifyDraftOrderResource),
  "draft_orders/update": upsert(shopifyDraftOrderResource),
  "draft_orders/delete": remove(shopifyDraftOrderResource),
  "products/create": upsert(shopifyProductResource),
  "products/update": upsert(shopifyProductResource),
  "products/delete": remove(shopifyProductResource),
  "customers/create": upsert(shopifyCustomerResource),
  "customers/update": upsert(shopifyCustomerResource),
  "customers/delete": remove(shopifyCustomerResource),
  "collections/create": upsert(shopifyCollectionResource),
  "collections/update": upsert(shopifyCollectionResource),
  "collections/delete": remove(shopifyCollectionResource),
  "fulfillments/create": {
    kind: "upsert",
    resource: shopifyFulfillmentResource,
    withFulfillmentOrdersOfOrder: true,
  },
  "fulfillments/update": {
    kind: "upsert",
    resource: shopifyFulfillmentResource,
    withFulfillmentOrdersOfOrder: true,
  },
  "fulfillment_events/create": upsert(shopifyFulfillmentEventResource),
  "fulfillment_events/delete": remove(shopifyFulfillmentEventResource),
  "order_transactions/create": upsert(shopifyOrderTransactionResource),
  "tender_transactions/create": upsert(shopifyTenderTransactionResource),
  "payment_terms/create": upsert(shopifyPaymentTermsResource),
  "payment_terms/update": upsert(shopifyPaymentTermsResource),
  "payment_terms/delete": remove(shopifyPaymentTermsResource),
  "refunds/create": upsert(shopifyRefundResource),
  "domains/create": upsert(shopifyDomainResource),
  "domains/update": upsert(shopifyDomainResource),
  "domains/destroy": remove(shopifyDomainResource),
  "shop/update": upsert(shopifyShopResource),
  "app/uninstalled": { kind: "uninstall" },
  ...Object.fromEntries(
    FULFILLMENT_ORDER_TOPICS.map((topic) => [
      topic,
      { kind: "fulfillmentOrders" } satisfies TopicHandling,
    ])
  ),
  ...Object.fromEntries(
    COMPLIANCE_TOPICS.map((topic) => [
      topic,
      { kind: "compliance" } satisfies TopicHandling,
    ])
  ),
};

export const handlingOf = (topic: string): TopicHandling | undefined =>
  TOPIC_HANDLING[topic];
