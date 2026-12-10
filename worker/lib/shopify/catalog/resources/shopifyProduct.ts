import type { ShopifyResource } from "../types";
import { commaSeparatedList } from "../conversions";
import { fetchProductMediaAndVariants } from "../fetchOnWebhook";
import { shopifyProductVariantResource } from "./shopifyProductVariant";

export const shopifyProductResource: ShopifyResource = {
  model: "shopifyProduct",
  gidType: "Product",
  // Media, variant media and two variant fields are in no payload.
  fetchOnWebhook: fetchProductMediaAndVariants,
  fields: {
    body_html: { type: "text" },
    category: { type: "json" },
    handle: { type: "text" },
    product_type: { type: "text" },
    published_at: { type: "dateTime" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_created_at: { type: "dateTime", payloadPath: "created_at" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    status: { type: "enum" },
    tags: { type: "json", fromPayload: commaSeparatedList },
    template_suffix: { type: "text" },
    title: { type: "text" },
    vendor: { type: "text" },
  },
  children: [
    {
      // A product payload lists at most 100 variants. With that many in it the
      // list may be cut off: the fetch above then reads them all. When it
      // could not, stored variants that are not in the list are kept.
      payloadKey: "variants",
      resource: shopifyProductVariantResource,
      parentLink: "product",
      complete: true,
      completeBelow: 100,
    },
  ],
};
