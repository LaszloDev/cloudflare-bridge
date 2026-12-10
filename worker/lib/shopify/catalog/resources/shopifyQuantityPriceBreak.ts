import type { ShopifyResource } from "../types";

export const shopifyQuantityPriceBreakResource: ShopifyResource = {
  model: "shopifyQuantityPriceBreak",
  fields: {
    minimum_quantity: { type: "number" },
    price: { type: "json" },
    price_list_id: { type: "link", to: "shopifyPriceList" },
    shop_id: { type: "link", to: "shopifyShop" },
    variant_id: { type: "link", to: "shopifyProductVariant" },
  },
};
