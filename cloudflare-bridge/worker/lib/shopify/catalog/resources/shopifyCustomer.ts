import { fetchCustomerOrderSummary } from "../fetchOnWebhook";
import type { ShopifyResource } from "../types";
import { shopifyCustomerAddressResource } from "./shopifyCustomerAddress";

export const shopifyCustomerResource: ShopifyResource = {
  model: "shopifyCustomer",
  gidType: "Customer",
  // `number_of_orders` and `last_order_id` are in no webhook payload.
  fetchOnWebhook: fetchCustomerOrderSummary,
  fields: {
    currency: { type: "text" },
    default_address_id: {
      type: "link",
      to: "shopifyCustomerAddress",
      payloadPath: "default_address.id",
    },
    email: { type: "text" },
    first_name: { type: "text" },
    last_name: { type: "text" },
    last_order_id: { type: "link", to: "shopifyOrder" },
    multipass_identifier: { type: "text" },
    note: { type: "text" },
    number_of_orders: { type: "number" },
    phone: { type: "text" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    state: { type: "enum" },
    tax_exempt: { type: "boolean" },
    tax_exemptions: { type: "enum" },
    verified_email: { type: "boolean" },
  },
  children: [
    {
      payloadKey: "addresses",
      resource: shopifyCustomerAddressResource,
      parentLink: "shopifyCustomer",
      complete: true,
    },
  ],
};
