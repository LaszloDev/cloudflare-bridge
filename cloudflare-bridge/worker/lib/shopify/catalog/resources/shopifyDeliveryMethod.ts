import type { ShopifyResource } from "../types";

export const shopifyDeliveryMethodResource: ShopifyResource = {
  model: "shopifyDeliveryMethod",
  fields: {
    additional_information: { type: "json" },
    branded_promise: { type: "json" },
    fulfillment_order_id: { type: "link", to: "shopifyFulfillmentOrder" },
    max_delivery_datetime: { type: "dateTime" },
    method_type: { type: "enum" },
    min_delivery_datetime: { type: "dateTime" },
    presented_name: { type: "text" },
    service_code: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    source_reference: { type: "text" },
  },
};
