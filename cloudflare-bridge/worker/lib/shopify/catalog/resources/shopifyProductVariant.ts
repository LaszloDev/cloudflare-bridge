import type { ShopifyResource } from "../types";

export const shopifyProductVariantResource: ShopifyResource = {
  model: "shopifyProductVariant",
  fields: {
    available_for_sale: { type: "boolean" },
    barcode: { type: "text" },
    compare_at_price: { type: "text" },
    inventory_policy: { type: "text" },
    inventory_quantity: { type: "number" },
    option1: { type: "text" },
    option2: { type: "text" },
    option3: { type: "text" },
    position: { type: "number" },
    presentment_prices: { type: "json" },
    price: { type: "text" },
    product_id: { type: "link", to: "shopifyProduct" },
    selected_options: { type: "json" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    sku: { type: "text" },
    tax_code: { type: "text" },
    taxable: { type: "boolean" },
    title: { type: "text" },
  },
};
