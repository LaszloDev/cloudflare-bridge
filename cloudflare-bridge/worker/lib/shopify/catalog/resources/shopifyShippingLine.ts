import type { ShopifyResource } from "../types";

export const shopifyShippingLineResource: ShopifyResource = {
  model: "shopifyShippingLine",
  fields: {
    carrier_identifier: { type: "text" },
    code: { type: "text" },
    current_discounted_price_set: { type: "json" },
    custom: { type: "boolean" },
    delivery_category: { type: "text" },
    discount_allocations: { type: "json" },
    discounted_price: { type: "text" },
    discounted_price_set: { type: "json" },
    is_removed: { type: "boolean" },
    order_id: { type: "link", to: "shopifyOrder" },
    phone: { type: "text" },
    price: { type: "text" },
    price_set: { type: "json" },
    requested_fulfillment_service_id: {
      type: "link",
      to: "shopifyFulfillmentService",
    },
    shipping_rate_handle: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    source: { type: "text" },
    tax_lines: { type: "json" },
    title: { type: "text" },
  },
};
