import type { ShopifyResource } from "../types";

export const shopifyCarrierServiceResource: ShopifyResource = {
  model: "shopifyCarrierService",
  fields: {
    active: { type: "boolean" },
    callback_url: { type: "text" },
    formatted_name: { type: "text" },
    icon: { type: "json" },
    name: { type: "text" },
    service_discovery: { type: "boolean" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
