import { fetchDraftOrderLineItemDetails } from "../fetchOnWebhook";
import type { ShopifyResource } from "../types";
import { shopifyCustomerResource } from "./shopifyCustomer";
import { commaSeparatedList } from "../conversions";
import { shopifyDraftOrderLineItemResource } from "./shopifyDraftOrderLineItem";

export const shopifyDraftOrderResource: ShopifyResource = {
  model: "shopifyDraftOrder",
  gidType: "DraftOrder",
  fetchOnWebhook: fetchDraftOrderLineItemDetails,
  linked: [{ payloadKey: "customer", resource: shopifyCustomerResource }],
  fields: {
    applied_discount: { type: "json" },
    billing_address: { type: "json" },
    completed_at: { type: "dateTime" },
    currency: { type: "text" },
    customer_id: {
      type: "link",
      to: "shopifyCustomer",
      payloadPath: "customer.id",
    },
    email: { type: "text" },
    invoice_sent_at: { type: "dateTime" },
    invoice_url: { type: "text" },
    name: { type: "text" },
    note: { type: "text" },
    note_attributes: { type: "json" },
    order_id: { type: "link", to: "shopifyOrder" },
    shipping_address: { type: "json" },
    shipping_line: { type: "json" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    status: { type: "enum" },
    subtotal_price: { type: "text" },
    tags: { type: "json", fromPayload: commaSeparatedList },
    tax_exempt: { type: "boolean" },
    tax_lines: { type: "json" },
    taxes_included: { type: "boolean" },
    total_price: { type: "text" },
    total_tax: { type: "text" },
  },
  children: [
    {
      payloadKey: "line_items",
      resource: shopifyDraftOrderLineItemResource,
      parentLink: "draftOrder",
      complete: true,
    },
  ],
};
