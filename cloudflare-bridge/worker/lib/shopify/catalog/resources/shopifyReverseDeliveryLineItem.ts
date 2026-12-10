import type { ShopifyResource } from "../types";

export const shopifyReverseDeliveryLineItemResource: ShopifyResource = {
  model: "shopifyReverseDeliveryLineItem",
  fields: {
    quantity: { type: "number" },
    reverse_delivery_id: { type: "link", to: "shopifyReverseDelivery" },
    reverse_fulfillment_order_line_item_id: {
      type: "link",
      to: "shopifyReverseFulfillmentOrderLineItem",
    },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
