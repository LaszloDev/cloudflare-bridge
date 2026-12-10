import type { ShopifyResource } from "../types";

export const shopifyReverseFulfillmentOrderLineItemResource: ShopifyResource = {
  model: "shopifyReverseFulfillmentOrderLineItem",
  fields: {
    fulfillment_line_item_id: {
      type: "link",
      to: "shopifyFulfillmentLineItem",
    },
    reverse_fulfillment_order_id: {
      type: "link",
      to: "shopifyReverseFulfillmentOrder",
    },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
