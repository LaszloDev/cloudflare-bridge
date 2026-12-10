import type { ShopifyResource } from "../types";
import { shopifyPaymentScheduleResource } from "./shopifyPaymentSchedule";

export const shopifyPaymentTermsResource: ShopifyResource = {
  model: "shopifyPaymentTerms",
  gidType: "PaymentTerms",
  fields: {
    draft_order_id: { type: "link", to: "shopifyDraftOrder" },
    due_in_days: { type: "number" },
    order_id: { type: "link", to: "shopifyOrder" },
    overdue: { type: "boolean" },
    payment_terms_name: { type: "text" },
    payment_terms_type: { type: "enum" },
    shop_id: { type: "link", to: "shopifyShop" },
    translated_name: { type: "text" },
  },
  children: [
    {
      payloadKey: "payment_schedules",
      resource: shopifyPaymentScheduleResource,
      parentLink: "paymentTerms",
      complete: true,
    },
  ],
};
