import type { ShopifyResource } from "../types";

export const shopifyFulfillmentOrderMerchantRequestResource: ShopifyResource = {
  model: "shopifyFulfillmentOrderMerchantRequest",
  fields: {
    fulfillment_order_id: { type: "link", to: "shopifyFulfillmentOrder" },
    kind: { type: "enum" },
    message: { type: "text" },
    request_options: { type: "json" },
    response_data: { type: "json" },
    sent_at: { type: "dateTime" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
