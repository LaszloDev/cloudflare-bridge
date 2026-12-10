import type { ShopifyResource } from "../types";

export const shopifyPaymentScheduleResource: ShopifyResource = {
  model: "shopifyPaymentSchedule",
  fields: {
    amount: { type: "text" },
    balance_due: { type: "text" },
    completed_at: { type: "dateTime" },
    currency: { type: "text" },
    due: { type: "boolean" },
    due_at: { type: "dateTime" },
    expected_payment_method: { type: "text" },
    issued_at: { type: "dateTime" },
    payment_terms_id: { type: "link", to: "shopifyPaymentTerms" },
    shop_id: { type: "link", to: "shopifyShop" },
    total_balance: { type: "text" },
  },
};
