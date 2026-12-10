import { fetchFulfillmentDisplayStatus } from "../fetchOnWebhook";
import type { ShopifyResource } from "../types";
import { shopifyFulfillmentLineItemResource } from "./shopifyFulfillmentLineItem";

export const shopifyFulfillmentResource: ShopifyResource = {
  model: "shopifyFulfillment",
  gidType: "Fulfillment",
  // `display_status` is in no webhook payload.
  fetchOnWebhook: fetchFulfillmentDisplayStatus,
  fields: {
    delivered_at: { type: "dateTime" },
    display_status: { type: "enum" },
    estimated_delivery_at: { type: "dateTime" },
    in_transit_at: { type: "dateTime" },
    name: { type: "text" },
    order_id: { type: "link", to: "shopifyOrder" },
    origin_address: { type: "json" },
    receipt: { type: "json" },
    requires_shipping: { type: "boolean" },
    service: { type: "text" },
    shipment_status: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    status: { type: "enum" },
    total_quantity: { type: "number" },
    tracking_company: { type: "text" },
    tracking_info: { type: "json" },
    tracking_number: { type: "text" },
    tracking_numbers: { type: "json" },
    tracking_url: { type: "text" },
    tracking_urls: { type: "json" },
  },
  children: [
    {
      // The payload lists the order's line items the fulfillment covers. The
      // `id` of an entry is the order line item's; the fulfillment line item
      // record has an id of our own.
      payloadKey: "line_items",
      resource: shopifyFulfillmentLineItemResource,
      parentLink: "fulfillment",
      complete: true,
      matchBy: { column: "order_line_item_id", payloadPath: "id" },
    },
  ],
};
