import type { ShopifyResource } from "../types";

export const shopifyFulfillmentOrderLineItemResource: ShopifyResource = {
  model: "shopifyFulfillmentOrderLineItem",
  fields: {
    financial_summaries: { type: "json" },
    fulfillment_order_id: { type: "link", to: "shopifyFulfillmentOrder" },
    image: { type: "json" },
    order_line_item_id: { type: "link", to: "shopifyOrderLineItem" },
    product_title: { type: "text" },
    quantity: { type: "number" },
    remaining_quantity: { type: "number" },
    requires_shipping: { type: "boolean" },
    shipping_line_id: { type: "link", to: "shopifyShippingLine" },
    shop_id: { type: "link", to: "shopifyShop" },
    sku: { type: "text" },
    variant_id: { type: "link", to: "shopifyProductVariant" },
    variant_title: { type: "text" },
    vendor: { type: "text" },
    warnings: { type: "json" },
    weight: { type: "json" },
  },
};
