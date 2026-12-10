// The query string Shopify adds when the admin opens the app
// (`?embedded=1&hmac=…&host=…&shop=…&timestamp=…`): an HMAC-SHA256 over the
// other parameters, keyed with the app's client secret. Checked by Shopify's
// library, which also refuses a timestamp more than 90 seconds off.

import { shopifyFor, type ShopifyAppConfig } from "./shopifyApi";

export type LaunchCheck = "valid" | "invalid" | "absent";

/**
 * Check the launch HMAC of a page URL. "absent" when the URL carries no
 * `hmac` (an in-app navigation), "invalid" when it carries one that does not
 * match or is too old.
 */
export async function checkLaunchHmac(
  url: URL,
  config: ShopifyAppConfig
): Promise<LaunchCheck> {
  if (!url.searchParams.has("hmac")) return "absent";
  try {
    const valid = await shopifyFor(config).utils.validateHmac(
      url.searchParams,
      { signator: "admin" }
    );
    return valid ? "valid" : "invalid";
  } catch {
    return "invalid";
  }
}
