import type { ShopifyResource } from "../types";

export const shopifyProductMediaResource: ShopifyResource = {
  model: "shopifyProductMedia",
  fields: {
    featured_media_for_product_id: { type: "link", to: "shopifyProduct" },
    file_id: { type: "link", to: "shopifyFile" },
    position: { type: "number" },
    product_id: { type: "link", to: "shopifyProduct" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
