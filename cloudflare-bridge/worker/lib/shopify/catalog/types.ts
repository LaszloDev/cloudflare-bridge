// The Shopify catalog: what Shopify's resources look like, independent of any
// one app. A resource entry lists the fields Shopify has for it, keyed by the
// column a model stores the field in, which is the key Shopify's webhook
// payload uses for it unless the entry says otherwise.
//
// Two uses:
//   - reference when writing a model's Drizzle file: the type of each field
//   - at run time, the few things a payload does not say by itself: a value
//     that has to be converted, a link whose id sits inside an object, and
//     the resources nested in a payload
//
// A model stores the fields it wants by having a column for them. The catalog
// may list more than a model stores, and a model may store Shopify fields the
// catalog does not list yet.

export type ShopifyFieldType =
  | "text"
  | "number"
  | "boolean"
  | "dateTime"
  | "json"
  /** One of a fixed set of values; stored as text. */
  | "enum"
  /** The id of another resource. */
  | "link";

export type ShopifyField = {
  type: ShopifyFieldType;
  /** For a link: the model it points at. */
  to?: string;
  /**
   * Where the payload holds the value, when it is not under the column's own
   * name. A dotted path reaches into a nested object (`customer.id`).
   */
  payloadPath?: string;
  /** Converts the payload's value into the stored one. */
  fromPayload?: (value: unknown) => unknown;
  /** The payload has this key, but with another meaning: never written. */
  neverFromPayload?: true;
};

export type ShopifyChildResource = {
  /** Key of the nested array (or single object) in the parent's payload. */
  payloadKey: string;
  resource: ShopifyResource;
  /** The link on the child that points at the parent, for example `order`. */
  parentLink: string;
  /**
   * True when the payload lists every child: children that are stored but
   * not listed were removed in Shopify and are deleted.
   */
  complete: boolean;
  /**
   * The payload cuts the list off at this many entries: a list this long may
   * be incomplete and deletes nothing.
   */
  completeBelow?: number;
  /**
   * For children Shopify gives no id of their own: the column that tells the
   * children of one parent apart, and where the payload holds its value. A
   * stored child with the same value is updated; otherwise one is created
   * with an id of our own.
   */
  matchBy?: { column: string; payloadPath: string };
};

/**
 * A resource a payload carries inside it that stands on its own: an order's
 * `customer`. It is written as its own record; the parent only links to it.
 */
export type ShopifyLinkedResource = {
  /** Key of the nested object in the payload. */
  payloadKey: string;
  resource: ShopifyResource;
};

/** Runs an Admin GraphQL operation; resolves with the response `data`. */
export type AdminGraphql = <Data = unknown>(
  query: string,
  variables?: Record<string, unknown>
) => Promise<Data>;

/** GETs a REST Admin API resource (`products/1/variants.json`). */
export type AdminRestGet = <Body = unknown>(
  path: string,
  query?: Record<string, string>
) => Promise<{ body: Body; nextPageInfo: string | undefined }>;

/** The Admin API of the shop a delivery belongs to. */
export type AdminApi = { graphql: AdminGraphql; restGet: AdminRestGet };

/** A record read from the Admin API: its values keyed by column name. */
export type FetchedRecord = {
  /** Shopify's id of the record. */
  id: string;
  columns: Record<string, unknown>;
};

/**
 * Records the Admin API lists for a record, which no payload carries: a
 * product's media, the products of a collection. Shopify gives such a record
 * no id; it is told apart from its siblings by one column.
 */
export type FetchedOwnedRecords = {
  model: string;
  /** The link on the owned record that points at its owner. */
  parentLink: string;
  /** The column that tells the records of one owner apart. */
  matchBy: string;
  /**
   * The owner, when it is not the fetched record itself but one of its
   * children: the variant a variant's media belongs to.
   */
  owner?: { model: string; id: string };
  /** False when the list was cut off: stored records are then kept. */
  complete: boolean;
  /** The records' values, keyed by column name. */
  records: Record<string, unknown>[];
};

/** Values read from the Admin API, keyed by column name. */
export type FetchedValues = {
  /** For the record itself. */
  columns?: Record<string, unknown>;
  /** For records it owns, by model and then by the child's id. */
  children?: {
    model: string;
    columnsById: Record<string, Record<string, unknown>>;
  }[];
  /**
   * Payload keys read in full, in the payload's own shape, in place of a
   * list the payload cuts off (a product's variants beyond the first 100).
   */
  payload?: Record<string, unknown>;
  /** Records that stand on their own and that owned records link to. */
  linked?: { model: string; records: FetchedRecord[] }[];
  owned?: FetchedOwnedRecords[];
};

export type ShopifyResource = {
  /** The model that mirrors the resource. */
  model: string;
  /**
   * The resource's type in Shopify's global ids (`gid://shopify/<type>/1`).
   * Given for resources a topic delivers directly: it tells a payload of the
   * wrong kind apart and names the resource in an Admin API lookup.
   */
  gidType?: string;
  /**
   * True when the payload's `updated_at` does not order the resource's
   * changes, so that an older one must not be dismissed as stale. The shop:
   * the REST shape and the GraphQL API report different times for it.
   */
  unorderedUpdates?: true;
  /** Shopify's fields of the resource, keyed by column name. */
  fields: Readonly<Record<string, ShopifyField>>;
  /** Resources a payload of this one carries inside it and that it owns. */
  children?: readonly ShopifyChildResource[];
  /** Resources a payload carries inside it that stand on their own. */
  linked?: readonly ShopifyLinkedResource[];
  /**
   * Reads the fields no webhook payload carries from the Admin API, when a
   * webhook delivers the resource. Undefined when Shopify no longer has it.
   */
  fetchOnWebhook?: (
    admin: AdminApi,
    id: string,
    /** The payload being written. */
    payload: Record<string, unknown>
  ) => Promise<FetchedValues | undefined>;
};
