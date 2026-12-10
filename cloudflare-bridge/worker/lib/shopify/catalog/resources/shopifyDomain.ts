import type { ShopifyResource } from "../types";

export const shopifyDomainResource: ShopifyResource = {
  model: "shopifyDomain",
  gidType: "Domain",
  fields: {
    host: { type: "text" },
    localization: { type: "json" },
    shop_id: { type: "link", to: "shopifyShop" },
    ssl_enabled: { type: "boolean" },
    url: { type: "text" },
  },
};
