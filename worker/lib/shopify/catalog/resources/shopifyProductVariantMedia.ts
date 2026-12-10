import type { ShopifyResource } from "../types";

export const shopifyProductVariantMediaResource: ShopifyResource = {
  model: "shopifyProductVariantMedia",
  fields: {
    file_id: { type: "link", to: "shopifyFile" },
    product_variant_id: { type: "link", to: "shopifyProductVariant" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
