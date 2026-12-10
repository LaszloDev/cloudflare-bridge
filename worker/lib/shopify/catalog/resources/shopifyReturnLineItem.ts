import type { ShopifyResource } from "../types";

export const shopifyReturnLineItemResource: ShopifyResource = {
  model: "shopifyReturnLineItem",
  fields: {
    customer_note: { type: "text" },
    quantity: { type: "number" },
    refundable_quantity: { type: "number" },
    refunded_quantity: { type: "number" },
    return_id: { type: "link", to: "shopifyReturn" },
    return_reason: { type: "enum" },
    return_reason_note: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
