import type { ShopifyResource } from "../types";

export const shopifyFulfillmentLineItemResource: ShopifyResource = {
  model: "shopifyFulfillmentLineItem",
  fields: {
    admin_graphql_api_id: { type: "text", neverFromPayload: true },
    discounted_total_set: { type: "json" },
    fulfillment_id: { type: "link", to: "shopifyFulfillment" },
    order_line_item_id: { type: "link", to: "shopifyOrderLineItem" },
    original_total_set: { type: "json" },
    quantity: { type: "number" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
