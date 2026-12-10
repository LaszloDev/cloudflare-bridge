import type { ShopifyResource } from "../types";

export const shopifyGdprRequestResource: ShopifyResource = {
  model: "shopifyGdprRequest",
  fields: {
    payload: { type: "json" },
    shop_id: { type: "link", to: "shopifyShop" },
    topic: { type: "enum" },
  },
};
