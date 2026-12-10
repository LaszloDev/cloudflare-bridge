import type { ShopifyResource } from "../types";

export const shopifyReverseFulfillmentOrderResource: ShopifyResource = {
  model: "shopifyReverseFulfillmentOrder",
  fields: {
    order_id: { type: "link", to: "shopifyOrder" },
    return_id: { type: "link", to: "shopifyReturn" },
    shop_id: { type: "link", to: "shopifyShop" },
    status: { type: "enum" },
    third_party_confirmation_status: { type: "enum" },
  },
};
