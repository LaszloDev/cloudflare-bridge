import type { ShopifyResource } from "../types";

export const shopifyReturnResource: ShopifyResource = {
  model: "shopifyReturn",
  fields: {
    decline: { type: "json" },
    name: { type: "text" },
    order_id: { type: "link", to: "shopifyOrder" },
    shop_id: { type: "link", to: "shopifyShop" },
    status: { type: "enum" },
    total_quantity: { type: "number" },
  },
};
