import type { ShopifyResource } from "../types";

export const shopifyFulfillmentServiceResource: ShopifyResource = {
  model: "shopifyFulfillmentService",
  fields: {
    admin_graphql_api_id: { type: "text" },
    callback_url: { type: "text" },
    format: { type: "text" },
    fulfillment_orders_opt_in: { type: "boolean" },
    handle: { type: "text" },
    inventory_management: { type: "boolean" },
    name: { type: "text" },
    requires_shipping_method: { type: "boolean" },
    service_name: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    tracking_support: { type: "boolean" },
    type: { type: "enum" },
  },
};
