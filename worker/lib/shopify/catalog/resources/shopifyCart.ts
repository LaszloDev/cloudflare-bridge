import type { ShopifyResource } from "../types";

export const shopifyCartResource: ShopifyResource = {
  model: "shopifyCart",
  fields: {
    note: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    token: { type: "text" },
  },
};
