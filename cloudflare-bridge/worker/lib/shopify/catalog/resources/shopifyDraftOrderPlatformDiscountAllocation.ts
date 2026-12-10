import type { ShopifyResource } from "../types";

export const shopifyDraftOrderPlatformDiscountAllocationResource: ShopifyResource =
  {
    model: "shopifyDraftOrderPlatformDiscountAllocation",
    fields: {
      draft_order_platform_discount_id: {
        type: "link",
        to: "shopifyDraftOrderPlatformDiscount",
      },
      quantity: { type: "number" },
      reduction_amount: { type: "json" },
      reduction_amount_set: { type: "json" },
      shop_id: { type: "link", to: "shopifyShop" },
      target: { type: "json" },
    },
  };
