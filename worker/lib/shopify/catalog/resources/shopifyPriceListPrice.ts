import type { ShopifyResource } from "../types";

export const shopifyPriceListPriceResource: ShopifyResource = {
  model: "shopifyPriceListPrice",
  fields: {
    compare_at_price: { type: "json" },
    origin_type: { type: "enum" },
    price: { type: "json" },
    price_list_id: { type: "link", to: "shopifyPriceList" },
    shop_id: { type: "link", to: "shopifyShop" },
    variant_id: { type: "link", to: "shopifyProductVariant" },
  },
};
