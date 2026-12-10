import type { ShopifyResource } from "../types";

export const shopifyRefundDutyResource: ShopifyResource = {
  model: "shopifyRefundDuty",
  fields: {
    amount_set: { type: "json" },
    refund_id: { type: "link", to: "shopifyRefund" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
