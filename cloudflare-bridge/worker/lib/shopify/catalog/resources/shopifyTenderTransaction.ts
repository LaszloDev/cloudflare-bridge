import type { ShopifyResource } from "../types";

export const shopifyTenderTransactionResource: ShopifyResource = {
  model: "shopifyTenderTransaction",
  gidType: "TenderTransaction",
  fields: {
    amount: { type: "text" },
    amount_set: { type: "json" },
    currency: { type: "text" },
    order_id: { type: "link", to: "shopifyOrder" },
    payment_details: { type: "json" },
    payment_method: { type: "text" },
    processed_at: { type: "dateTime" },
    remote_reference: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    test: { type: "boolean" },
  },
};
