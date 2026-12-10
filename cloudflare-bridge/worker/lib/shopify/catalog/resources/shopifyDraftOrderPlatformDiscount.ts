import type { ShopifyResource } from "../types";

export const shopifyDraftOrderPlatformDiscountResource: ShopifyResource = {
  model: "shopifyDraftOrderPlatformDiscount",
  fields: {
    automatic_discount: { type: "boolean" },
    bxgy_discount: { type: "boolean" },
    code: { type: "text" },
    discountclass: { type: "enum" },
    draft_order_id: { type: "link", to: "shopifyDraftOrder" },
    presentation_level: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    short_summary: { type: "text" },
    summary: { type: "text" },
    title: { type: "text" },
    total_amount: { type: "json" },
    total_amount_price_set: { type: "json" },
  },
};
