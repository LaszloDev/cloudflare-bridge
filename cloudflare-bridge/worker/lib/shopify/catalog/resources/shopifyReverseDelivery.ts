import type { ShopifyResource } from "../types";

export const shopifyReverseDeliveryResource: ShopifyResource = {
  model: "shopifyReverseDelivery",
  fields: {
    deliverable: { type: "json" },
    reverse_fulfillment_order_id: {
      type: "link",
      to: "shopifyReverseFulfillmentOrder",
    },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
