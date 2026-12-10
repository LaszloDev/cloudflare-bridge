import type { ShopifyResource } from "../types";

export const shopifyFulfillmentOrderResource: ShopifyResource = {
  model: "shopifyFulfillmentOrder",
  fields: {
    order_id: { type: "link", to: "shopifyOrder" },
    shop_id: { type: "link", to: "shopifyShop" },
    status: { type: "enum" },
  },
};
