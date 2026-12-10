import type { ShopifyResource } from "../types";

export const shopifyFulfillmentEventResource: ShopifyResource = {
  model: "shopifyFulfillmentEvent",
  gidType: "FulfillmentEvent",
  fields: {
    address1: { type: "text" },
    city: { type: "text" },
    country: { type: "text" },
    estimated_delivery_at: { type: "dateTime" },
    fulfillment_id: { type: "link", to: "shopifyFulfillment" },
    happened_at: { type: "dateTime" },
    latitude: { type: "number" },
    longitude: { type: "number" },
    message: { type: "text" },
    order_id: { type: "link", to: "shopifyOrder" },
    province: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    status: { type: "enum" },
    zip: { type: "text" },
  },
};
