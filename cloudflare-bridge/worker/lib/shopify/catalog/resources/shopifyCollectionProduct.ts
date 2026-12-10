import type { ShopifyResource } from "../types";

export const shopifyCollectionProductResource: ShopifyResource = {
  model: "shopifyCollectionProduct",
  fields: {
    collection_id: { type: "link", to: "shopifyCollection" },
    product_id: { type: "link", to: "shopifyProduct" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
