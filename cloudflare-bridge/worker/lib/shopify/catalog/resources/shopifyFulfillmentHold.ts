import type { ShopifyResource } from "../types";

export const shopifyFulfillmentHoldResource: ShopifyResource = {
  model: "shopifyFulfillmentHold",
  fields: {
    display_reason: { type: "text" },
    fulfillment_order_id: { type: "link", to: "shopifyFulfillmentOrder" },
    handle: { type: "text" },
    held_by_requesting_app: { type: "boolean" },
    reason: { type: "enum" },
    reason_notes: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
