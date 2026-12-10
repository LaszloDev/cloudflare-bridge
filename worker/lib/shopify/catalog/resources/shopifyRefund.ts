import type { ShopifyResource } from "../types";
import { shopifyOrderAdjustmentResource } from "./shopifyOrderAdjustment";
import { shopifyRefundLineItemResource } from "./shopifyRefundLineItem";

export const shopifyRefundResource: ShopifyResource = {
  model: "shopifyRefund",
  gidType: "Refund",
  fields: {
    note: { type: "text" },
    order_id: { type: "link", to: "shopifyOrder" },
    processed_at: { type: "dateTime" },
    restock: { type: "boolean" },
    return_id: { type: "link", to: "shopifyReturn" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    total_refunded_set: { type: "json" },
  },
  children: [
    {
      payloadKey: "refund_line_items",
      resource: shopifyRefundLineItemResource,
      parentLink: "refund",
      complete: true,
    },
    {
      payloadKey: "order_adjustments",
      resource: shopifyOrderAdjustmentResource,
      parentLink: "refund",
      complete: true,
    },
  ],
};
