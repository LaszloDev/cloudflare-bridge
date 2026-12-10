// Serves the admin SPA's HTML. One build serves every environment, so the
// values that differ per environment are written into the page here, at
// request time:
//   - <meta name="shopify-api-key">: App Bridge reads the app's client id
//     from it; each Preview runs a different Shopify app.
//   - window.gadgetConfig: the object the SPA already reads
//     (`environment`, `apiKeys.shopify`) plus `env`, the public values the
//     build maps `process.env.GADGET_PUBLIC_*` to (see vite.config.ts).
//
// A launch from the Shopify admin carries an `hmac` query parameter; a wrong
// one is refused. The CSP `frame-ancestors` header lets only the shop's admin
// frame the app, as Shopify requires for embedded apps.
//
// Opened in a browser tab of its own (not framed by the Shopify admin), the
// page is served without App Bridge and with `standalone: true` in its
// config; the SPA then signs in through Shopify (standaloneAuth.ts).

import type { Context } from "hono";

import { isApiKeyAuthOn } from "../lib/auth/createAuth";
import { resolveEnvironmentName } from "../lib/environment";
import { checkLaunchHmac } from "../lib/shopify/launchHmac";
import { shopifyAppConfigOf } from "../lib/shopify/shopifyApi";
import { isMyshopifyDomain } from "../lib/shopify/sessionToken";

/** Worker vars named PUBLIC_<NAME> reach the page as GADGET_PUBLIC_<NAME>. */
const PUBLIC_VARIABLE_PREFIX = "PUBLIC_";

export type PageConfig = {
  environment: string;
  apiKeys: { shopify: string };
  env: Record<string, string>;
  /** True when the page is not framed by the Shopify admin. */
  standalone: boolean;
  /**
   * True when this deployment signs accounts in with email and password
   * (cloudflare-bridge/worker/lib/auth/createAuth.ts); the sign-in page then shows that form.
   */
  passwordSignIn: boolean;
};

/**
 * True for a page load in a browser tab of its own. The browser says where
 * a document goes (`Sec-Fetch-Dest`: `document` for a tab, `iframe` inside
 * the Shopify admin). A load that carries Shopify's `host` or `embedded`
 * parameter is on its way into the admin (App Bridge moves it there), and a
 * browser that does not send the header is treated as the admin, as before.
 */
export const isStandaloneLoad = (request: Request): boolean => {
  if (request.headers.get("sec-fetch-dest") !== "document") return false;
  const searchParams = new URL(request.url).searchParams;
  return !searchParams.has("host") && !searchParams.has("embedded");
};

export const buildPageConfig = (
  env: Env,
  requestUrl: string,
  standalone = false
): PageConfig => {
  const environment = resolveEnvironmentName(env, requestUrl);
  const publicValues: Record<string, string> = {
    GADGET_PUBLIC_APP_ENV: environment,
    GADGET_PUBLIC_SHOPIFY_APP_URL: `${new URL(requestUrl).origin}/`,
  };
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith(PUBLIC_VARIABLE_PREFIX) && typeof value === "string") {
      publicValues[`GADGET_${name}`] = value;
    }
  }
  return {
    environment,
    apiKeys: { shopify: env.SHOPIFY_API_KEY },
    env: publicValues,
    standalone,
    passwordSignIn: isApiKeyAuthOn(env),
  };
};

/** `<` escaped so a value can never close the inline script. */
const toInlineJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c");

export const frameAncestorsFor = (shopParameter: string | null): string => {
  const shopOrigin =
    shopParameter && isMyshopifyDomain(shopParameter)
      ? `https://${shopParameter}`
      : "https://*.myshopify.com";
  return `frame-ancestors ${shopOrigin} https://admin.shopify.com;`;
};

export async function serveAdminPage(
  context: Context<{ Bindings: Env }>
): Promise<Response> {
  const url = new URL(context.req.url);

  const shopifyConfig = shopifyAppConfigOf(context.env);
  if (shopifyConfig) {
    const launch = await checkLaunchHmac(url, shopifyConfig);
    if (launch === "invalid") {
      return context.text("Invalid Shopify launch signature", 401);
    }
  }

  const assetResponse = await context.env.ASSETS.fetch(context.req.raw);
  const contentType = assetResponse.headers.get("content-type") ?? "";
  if (!contentType.startsWith("text/html")) return assetResponse;

  const standalone = isStandaloneLoad(context.req.raw);
  const config = buildPageConfig(context.env, context.req.url, standalone);
  const rewritten = new HTMLRewriter()
    .on('script[src*="app-bridge.js"]', {
      element(element) {
        // Outside the Shopify admin App Bridge has nothing to talk to.
        if (standalone) element.remove();
      },
    })
    .on('meta[name="shopify-api-key"]', {
      element(element) {
        element.setAttribute("content", config.apiKeys.shopify);
      },
    })
    .on("head", {
      element(element) {
        element.append(
          `<script>window.gadgetConfig=${toInlineJson(config)};</script>`,
          { html: true }
        );
      },
    })
    .transform(assetResponse);

  const response = new Response(rewritten.body, rewritten);
  response.headers.set(
    "content-security-policy",
    frameAncestorsFor(url.searchParams.get("shop"))
  );
  // The page carries per-environment values; never serve it from a cache.
  response.headers.set("cache-control", "no-store");
  return response;
}
