import type { ShopifyResource } from "../types";

export const shopifyOrderAdjustmentResource: ShopifyResource = {
  model: "shopifyOrderAdjustment",
  fields: {
    amount: { type: "text" },
    amount_set: { type: "json" },
    kind: { type: "text" },
    order_id: { type: "link", to: "shopifyOrder" },
    reason: { type: "enum" },
    refund_id: { type: "link", to: "shopifyRefund" },
    shop_id: { type: "link", to: "shopifyShop" },
    tax_amount: { type: "text" },
    tax_amount_set: { type: "json" },
  },
};
