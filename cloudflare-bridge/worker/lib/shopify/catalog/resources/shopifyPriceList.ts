import type { ShopifyResource } from "../types";

export const shopifyPriceListResource: ShopifyResource = {
  model: "shopifyPriceList",
  fields: {
    catalog_id: { type: "link", to: "shopifyCatalog" },
    currency: { type: "enum" },
    fixed_prices_count: { type: "number" },
    name: { type: "text" },
    parent: { type: "json" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
