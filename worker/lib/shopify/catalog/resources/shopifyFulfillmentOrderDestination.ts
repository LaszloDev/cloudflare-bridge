import type { ShopifyResource } from "../types";

export const shopifyFulfillmentOrderDestinationResource: ShopifyResource = {
  model: "shopifyFulfillmentOrderDestination",
  fields: {
    address1: { type: "text" },
    address2: { type: "text" },
    city: { type: "text" },
    company: { type: "text" },
    country_code: { type: "enum" },
    email: { type: "text" },
    first_name: { type: "text" },
    fulfillment_order_id: { type: "link", to: "shopifyFulfillmentOrder" },
    last_name: { type: "text" },
    phone: { type: "text" },
    province: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    zip: { type: "text" },
  },
};
