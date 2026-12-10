import type { ShopifyResource } from "../types";

export const shopifyExchangeLineItemResource: ShopifyResource = {
  model: "shopifyExchangeLineItem",
  fields: {
    order_line_item_id: { type: "link", to: "shopifyOrderLineItem" },
    return_id: { type: "link", to: "shopifyReturn" },
    shop_id: { type: "link", to: "shopifyShop" },
  },
};
