import type { ShopifyResource } from "../types";

export const shopifyReverseFulfillmentOrderDispositionResource: ShopifyResource =
  {
    model: "shopifyReverseFulfillmentOrderDisposition",
    fields: {
      quantity: { type: "number" },
      reverse_delivery_line_item_id: {
        type: "link",
        to: "shopifyReverseDeliveryLineItem",
      },
      reverse_fulfillment_order_line_item_id: {
        type: "link",
        to: "shopifyReverseFulfillmentOrderLineItem",
      },
      shop_id: { type: "link", to: "shopifyShop" },
      type: { type: "enum" },
    },
  };
