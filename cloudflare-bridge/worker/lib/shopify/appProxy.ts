// Verifies a request Shopify's App Proxy forwarded from a storefront
// (`/apps/<subpath>/…`). Shopify adds `shop`, `timestamp`,
// `logged_in_customer_id`, `path_prefix` and `signature` to the query string;
// the signature is an HMAC-SHA256 of all other parameters, made with the
// app's client secret. Only a verified request may be trusted for its shop
// and its logged-in customer.

const textEncoder = new TextEncoder();

/** How old a signed request may be. Shopify signs each request as it sends it. */
const MAX_AGE_SECONDS = 5 * 60;

/** The parameters Shopify adds to a forwarded request. */
const SHOPIFY_PARAMETERS = [
  "shop",
  "timestamp",
  "signature",
  "logged_in_customer_id",
  "path_prefix",
];

export type AppProxyRequest = {
  shopDomain: string;
  /** Undefined when the shopper is not logged in. */
  loggedInCustomerId: string | undefined;
};

export type AppProxyCheck =
  /** The query string carries no signature: not an App Proxy request. */
  | { status: "unsigned" }
  | {
      status: "invalid";
      reason: "signature" | "expired" | "shop" | "repeated parameter";
    }
  | { status: "verified"; proxy: AppProxyRequest };

const toHex = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const fromHex = (hex: string): Uint8Array | null => {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

/**
 * What Shopify signs: every parameter but `signature` as `name=value`, a
 * repeated parameter's values joined with a comma, sorted, and put together
 * with nothing in between.
 */
export const appProxySignedText = (query: URLSearchParams): string => {
  const names = [...new Set(query.keys())].filter(
    (name) => name !== "signature"
  );
  return names
    .map((name) => `${name}=${query.getAll(name).join(",")}`)
    .sort()
    .join("");
};

/** The signature Shopify would add to `query`. Used by tests. */
export async function signAppProxyQuery(
  apiSecret: string,
  query: URLSearchParams
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return toHex(
    await crypto.subtle.sign(
      "HMAC",
      key,
      textEncoder.encode(appProxySignedText(query))
    )
  );
}

export async function checkAppProxyRequest(
  apiSecret: string,
  query: URLSearchParams,
  now: Date = new Date()
): Promise<AppProxyCheck> {
  const signatureHex = query.get("signature");
  if (signatureHex === null) return { status: "unsigned" };

  // Shopify sends each of its own parameters once. A second value would let
  // the signed text (`shop=a,b`) and the value read here (`a`) differ.
  for (const name of SHOPIFY_PARAMETERS) {
    if (query.getAll(name).length > 1) {
      return { status: "invalid", reason: "repeated parameter" };
    }
  }

  const signature = fromHex(signatureHex);
  if (!signature) return { status: "invalid", reason: "signature" };
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  // `verify` compares in constant time.
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    textEncoder.encode(appProxySignedText(query))
  );
  if (!valid) return { status: "invalid", reason: "signature" };

  const timestamp = Number(query.get("timestamp"));
  if (
    !Number.isFinite(timestamp) ||
    Math.abs(now.getTime() / 1000 - timestamp) > MAX_AGE_SECONDS
  ) {
    return { status: "invalid", reason: "expired" };
  }

  const shopDomain = query.get("shop");
  if (!shopDomain) return { status: "invalid", reason: "shop" };

  return {
    status: "verified",
    proxy: {
      shopDomain,
      loggedInCustomerId: query.get("logged_in_customer_id") || undefined,
    },
  };
}
