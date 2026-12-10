import { fetchCollectionImageAndProducts } from "../fetchOnWebhook";
import type { ShopifyResource } from "../types";

export const shopifyCollectionResource: ShopifyResource = {
  model: "shopifyCollection",
  gidType: "Collection",
  // Which products the collection holds, and its image, are in no payload.
  fetchOnWebhook: fetchCollectionImageAndProducts,
  fields: {
    active_products_count: { type: "json" },
    body_html: { type: "text" },
    collection_type: { type: "enum" },
    handle: { type: "text" },
    // The REST API has an `image` in another shape; the fetch supplies it.
    image: { type: "json", neverFromPayload: true },
    published_at: { type: "dateTime" },
    published_scope: { type: "text" },
    rules: { type: "json" },
    shop_id: { type: "link", to: "shopifyShop" },
    shopify_updated_at: { type: "dateTime", payloadPath: "updated_at" },
    sort_order: { type: "enum" },
    template_suffix: { type: "text" },
    title: { type: "text" },
  },
};
