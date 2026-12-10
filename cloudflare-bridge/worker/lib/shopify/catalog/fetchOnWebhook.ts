// Fields no webhook payload carries, read from the Admin GraphQL API when a
// webhook delivers their resource. A resource names its function in
// `fetchOnWebhook`. The values are stored in the shape the API returns them.

import type {
  AdminApi,
  FetchedOwnedRecords,
  FetchedRecord,
  FetchedValues,
} from "./types";

const numericIdOf = (gid: unknown): string | null =>
  typeof gid === "string" ? (/\/(\d+)(?:\?.*)?$/.exec(gid)?.[1] ?? null) : null;

const MONEY_BAG = `shopMoney { amount currencyCode } presentmentMoney { amount currencyCode }`;

/** How many orders the customer placed, and the latest of them. */
export async function fetchCustomerOrderSummary(
  { graphql }: AdminApi,
  id: string
): Promise<FetchedValues | undefined> {
  const data = await graphql<{
    customer: {
      numberOfOrders: string;
      lastOrder: { id: string } | null;
    } | null;
  }>(
    `
      query CustomerOrderSummary($id: ID!) {
        customer(id: $id) {
          numberOfOrders
          lastOrder {
            id
          }
        }
      }
    `,
    { id: `gid://shopify/Customer/${id}` }
  );
  if (!data.customer) return undefined;
  return {
    columns: {
      number_of_orders: Number(data.customer.numberOfOrders),
      last_order_id: numericIdOf(data.customer.lastOrder?.id),
    },
  };
}

/** The fulfillment's status as the Shopify admin shows it. */
export async function fetchFulfillmentDisplayStatus(
  { graphql }: AdminApi,
  id: string
): Promise<FetchedValues | undefined> {
  const data = await graphql<{
    fulfillment: { displayStatus: string | null } | null;
  }>(
    `
      query FulfillmentDisplayStatus($id: ID!) {
        fulfillment(id: $id) {
          displayStatus
        }
      }
    `,
    { id: `gid://shopify/Fulfillment/${id}` }
  );
  if (!data.fulfillment) return undefined;
  return { columns: { display_status: data.fulfillment.displayStatus } };
}

/** Line items read per draft order. */
const DRAFT_ORDER_LINE_ITEM_PAGE_SIZE = 250;

/**
 * The parts of a draft order's line items only the GraphQL API has: custom
 * attributes and the amounts as money bags.
 */
export async function fetchDraftOrderLineItemDetails(
  { graphql }: AdminApi,
  id: string
): Promise<FetchedValues | undefined> {
  const data = await graphql<{
    draftOrder: {
      lineItems: {
        nodes: {
          id: string;
          customAttributes: unknown;
          customAttributesV2: unknown;
          discountedTotalSet: unknown;
          originalUnitPriceWithCurrency: unknown;
        }[];
      };
    } | null;
  }>(
    `query DraftOrderLineItemDetails($id: ID!) {
      draftOrder(id: $id) {
        lineItems(first: ${DRAFT_ORDER_LINE_ITEM_PAGE_SIZE}) {
          nodes {
            id
            customAttributes { key value }
            customAttributesV2 { key value }
            discountedTotalSet { ${MONEY_BAG} }
            originalUnitPriceWithCurrency { amount currencyCode }
          }
        }
      }
    }`,
    { id: `gid://shopify/DraftOrder/${id}` }
  );
  if (!data.draftOrder) return undefined;
  const columnsById: Record<string, Record<string, unknown>> = {};
  for (const lineItem of data.draftOrder.lineItems.nodes) {
    const lineItemId = numericIdOf(lineItem.id);
    if (!lineItemId) continue;
    columnsById[lineItemId] = {
      custom_attributes: lineItem.customAttributes,
      custom_attributes_v2: lineItem.customAttributesV2,
      discounted_total_set: lineItem.discountedTotalSet,
      original_unit_price_with_currency: lineItem.originalUnitPriceWithCurrency,
    };
  }
  return {
    children: [{ model: "shopifyDraftOrderLineItem", columnsById }],
  };
}

type Connection<Node> = {
  nodes: Node[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

/**
 * Pages read per connection before a list counts as cut off. A list that is
 * cut off writes what was read and deletes nothing.
 */
const MAXIMUM_PAGES = 40;

/** Reads every page of a connection, up to MAXIMUM_PAGES. */
const readConnection = async <Node>(
  readPage: (after: string | null) => Promise<Connection<Node> | undefined>
): Promise<{ nodes: Node[]; complete: boolean } | undefined> => {
  const nodes: Node[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAXIMUM_PAGES; page += 1) {
    const connection = await readPage(after);
    if (!connection) return undefined;
    nodes.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) return { nodes, complete: true };
    after = connection.pageInfo.endCursor;
  }
  return { nodes, complete: false };
};

/** What each type of file has beyond the fields all of them share. */
const FILE_TYPE_FIELDS = `
  ... on MediaImage {
    image { id width height originalSrc: url }
    mimeType
  }
  ... on ExternalVideo {
    embedUrl
    host
    originUrl
  }
  ... on Video {
    duration
    filename
    originalSource { fileSize format height mimeType url width }
    sources { fileSize format height mimeType url width }
  }
  ... on Model3d {
    boundingBox { size { x y z } }
    filename
    originalSource { filesize format mimeType url }
    sources { filesize format mimeType url }
  }
`;

const FILE_ERROR_FIELDS = `code details message`;

/**
 * A file where the API returns the `Media` interface (a product's media).
 * `image` keeps the stored shape of the previous platform, which names the
 * URL `originalSrc`.
 */
export const MEDIA_NODE_FIELDS = `
  __typename
  id
  alt
  preview { image { id url width height } status }
  mediaContentType
  mediaErrors { ${FILE_ERROR_FIELDS} }
  mediaWarnings { code message }
  status
  ... on File {
    createdAt
    updatedAt
    fileStatus
    fileErrors { ${FILE_ERROR_FIELDS} }
  }
  ${FILE_TYPE_FIELDS}
`;

/** A file where the API returns the `File` interface (the shop's files). */
export const FILE_NODE_FIELDS = `
  __typename
  id
  alt
  createdAt
  updatedAt
  fileStatus
  fileErrors { ${FILE_ERROR_FIELDS} }
  preview { image { id url width height } status }
  ... on Media {
    mediaContentType
    mediaErrors { ${FILE_ERROR_FIELDS} }
    mediaWarnings { code message }
    status
  }
  ... on GenericFile {
    mimeType
    originalFileSize
    url
  }
  ${FILE_TYPE_FIELDS}
`;

export type FileNode = { id: string; __typename: string } & Record<
  string,
  unknown
>;

/** A file node's values, keyed by the columns of `shopifyFile`. */
export const fileRecordOf = (node: FileNode): FetchedRecord | undefined => {
  const id = numericIdOf(node.id);
  if (!id) return undefined;
  return {
    id,
    columns: {
      alt: node.alt,
      bounding_box: node.boundingBox,
      duration: node.duration,
      embed_url: node.embedUrl,
      file_errors: node.fileErrors,
      file_status: node.fileStatus,
      filename: node.filename,
      host: node.host,
      image: node.image,
      media_content_type: node.mediaContentType,
      media_errors: node.mediaErrors,
      media_warnings: node.mediaWarnings,
      mimetype: node.mimeType,
      origin_url: node.originUrl,
      original_file_size: node.originalFileSize,
      original_source: node.originalSource,
      preview: node.preview,
      shopify_created_at: node.createdAt,
      shopify_updated_at: node.updatedAt,
      sources: node.sources,
      status: node.status,
      type: node.__typename,
      url: node.url,
    },
  };
};

const MEDIA_PAGE_SIZE = 100;
/**
 * Kept low: Shopify prices a query by the page sizes it asks for, media per
 * variant included, and refuses one above 1,000 points.
 */
const VARIANT_PAGE_SIZE = 50;
/** Media read per variant; a variant has one image, rarely more. */
const VARIANT_MEDIA_PAGE_SIZE = 10;
/** A product payload lists at most this many variants. */
const PAYLOAD_VARIANT_LIMIT = 100;
const REST_VARIANT_PAGE_SIZE = 250;

type VariantNode = {
  id: string;
  availableForSale: boolean;
  selectedOptions: { name: string; value: string }[];
  media: Connection<{ id: string }>;
};

/**
 * What a product payload does not carry: its media (the files, their order
 * and which one is featured), each variant's media, the variant fields only
 * the GraphQL API has, and the variants beyond the first 100.
 */
export async function fetchProductMediaAndVariants(
  { graphql, restGet }: AdminApi,
  id: string,
  payload: Record<string, unknown>
): Promise<FetchedValues | undefined> {
  const productGid = `gid://shopify/Product/${id}`;
  let featuredMediaId: string | null = null;

  const media = await readConnection<FileNode>(async (after) => {
    const data = await graphql<{
      product: {
        featuredMedia: { id: string } | null;
        media: Connection<FileNode>;
      } | null;
    }>(
      `query ProductMedia($id: ID!, $after: String) {
        product(id: $id) {
          featuredMedia { id }
          media(first: ${MEDIA_PAGE_SIZE}, after: $after) {
            nodes { ${MEDIA_NODE_FIELDS} }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { id: productGid, after }
    );
    if (!data.product) return undefined;
    featuredMediaId = numericIdOf(data.product.featuredMedia?.id);
    return data.product.media;
  });
  if (!media) return undefined;

  const variants = await readConnection<VariantNode>(async (after) => {
    const data = await graphql<{
      product: { variants: Connection<VariantNode> } | null;
    }>(
      `query ProductVariantDetails($id: ID!, $after: String) {
        product(id: $id) {
          variants(first: ${VARIANT_PAGE_SIZE}, after: $after) {
            nodes {
              id
              availableForSale
              selectedOptions { name value }
              media(first: ${VARIANT_MEDIA_PAGE_SIZE}) {
                nodes { id }
                pageInfo { hasNextPage endCursor }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { id: productGid, after }
    );
    return data.product?.variants;
  });
  if (!variants) return undefined;

  const files = media.nodes
    .map(fileRecordOf)
    .filter((file): file is FetchedRecord => file !== undefined);
  const owned: FetchedOwnedRecords[] = [
    {
      model: "shopifyProductMedia",
      parentLink: "product",
      matchBy: "file_id",
      complete: media.complete,
      records: files.map((file, index) => ({
        file_id: file.id,
        position: index + 1,
        featured_media_for_product_id: file.id === featuredMediaId ? id : null,
      })),
    },
  ];
  const variantColumnsById: Record<string, Record<string, unknown>> = {};
  for (const variant of variants.nodes) {
    const variantId = numericIdOf(variant.id);
    if (!variantId) continue;
    variantColumnsById[variantId] = {
      available_for_sale: variant.availableForSale,
      selected_options: variant.selectedOptions,
    };
    owned.push({
      model: "shopifyProductVariantMedia",
      parentLink: "productVariant",
      matchBy: "file_id",
      owner: { model: "shopifyProductVariant", id: variantId },
      complete: !variant.media.pageInfo.hasNextPage,
      records: variant.media.nodes.flatMap((variantMedia) => {
        const fileId = numericIdOf(variantMedia.id);
        return fileId ? [{ file_id: fileId }] : [];
      }),
    });
  }

  const fetched: FetchedValues = {
    linked: [{ model: "shopifyFile", records: files }],
    owned,
    children: [
      { model: "shopifyProductVariant", columnsById: variantColumnsById },
    ],
  };

  // The payload cuts its variants off at 100: read them all, in the
  // payload's shape, from the REST API.
  const payloadVariants = payload.variants;
  if (
    Array.isArray(payloadVariants) &&
    payloadVariants.length >= PAYLOAD_VARIANT_LIMIT
  ) {
    const allVariants: unknown[] = [];
    let pageInfo: string | undefined;
    for (let page = 0; page < MAXIMUM_PAGES; page += 1) {
      const response = await restGet<{ variants: unknown[] }>(
        `products/${id}/variants.json`,
        pageInfo
          ? { limit: String(REST_VARIANT_PAGE_SIZE), page_info: pageInfo }
          : { limit: String(REST_VARIANT_PAGE_SIZE) }
      );
      allVariants.push(...response.body.variants);
      pageInfo = response.nextPageInfo;
      if (pageInfo) continue;
      // The list replaces the payload's, and stored variants missing from it
      // are deleted. It is trusted only when it holds every variant the
      // GraphQL API listed.
      const listedIds = new Set(
        allVariants.map((variant) =>
          String((variant as { id?: unknown } | null)?.id)
        )
      );
      const holdsEveryVariant =
        variants.complete &&
        variants.nodes.every((variant) =>
          listedIds.has(numericIdOf(variant.id) ?? "")
        );
      if (holdsEveryVariant) fetched.payload = { variants: allVariants };
      break;
    }
  }
  return fetched;
}

const COLLECTION_PRODUCT_PAGE_SIZE = 250;

type CollectionImage = {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
  altText: string | null;
};

/**
 * Which products are in the collection, and its image. The image is in no
 * webhook payload; the REST API has it in another shape than the one stored.
 */
export async function fetchCollectionImageAndProducts(
  { graphql }: AdminApi,
  id: string
): Promise<FetchedValues | undefined> {
  let image: CollectionImage | null = null;
  const products = await readConnection<{ id: string }>(async (after) => {
    const data = await graphql<{
      collection: {
        image: CollectionImage | null;
        products: Connection<{ id: string }>;
      } | null;
    }>(
      `query CollectionImageAndProducts($id: ID!, $after: String) {
        collection(id: $id) {
          image { id url width height altText }
          products(first: ${COLLECTION_PRODUCT_PAGE_SIZE}, after: $after) {
            nodes { id }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { id: `gid://shopify/Collection/${id}`, after }
    );
    image = data.collection?.image ?? null;
    return data.collection?.products;
  });
  if (!products) return undefined;
  return {
    columns: { image },
    owned: [
      {
        model: "shopifyCollectionProduct",
        parentLink: "collection",
        matchBy: "product_id",
        complete: products.complete,
        records: products.nodes.flatMap((product) => {
          const productId = numericIdOf(product.id);
          return productId ? [{ product_id: productId }] : [];
        }),
      },
    ],
  };
}
