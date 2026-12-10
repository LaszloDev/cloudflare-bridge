import type { ShopifyResource } from "../types";

export const shopifyCatalogResource: ShopifyResource = {
  model: "shopifyCatalog",
  fields: {
    shop_id: { type: "link", to: "shopifyShop" },
    status: { type: "enum" },
    title: { type: "text" },
    type: { type: "enum" },
  },
};
