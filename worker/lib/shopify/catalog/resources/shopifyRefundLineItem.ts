import type { ShopifyResource } from "../types";

export const shopifyRefundLineItemResource: ShopifyResource = {
  model: "shopifyRefundLineItem",
  fields: {
    order_line_item_id: {
      type: "link",
      to: "shopifyOrderLineItem",
      payloadPath: "line_item_id",
    },
    price_set: { type: "json" },
    quantity: { type: "number" },
    refund_id: { type: "link", to: "shopifyRefund" },
    restock_type: { type: "enum" },
    shop_id: { type: "link", to: "shopifyShop" },
    subtotal: { type: "number" },
    subtotal_set: { type: "json" },
    total_tax: { type: "number" },
    total_tax_set: { type: "json" },
  },
};
