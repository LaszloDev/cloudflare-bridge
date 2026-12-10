import type { ShopifyResource } from "../types";

export const shopifyReturnShippingFeeResource: ShopifyResource = {
  model: "shopifyReturnShippingFee",
  fields: {
    amount_set: { type: "json" },
    return_id: { type: "link", to: "shopifyReturn" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
