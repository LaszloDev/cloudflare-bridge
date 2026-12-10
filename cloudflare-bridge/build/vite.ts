// What the app's build and test configs take from the bridge
// (vite.cf.config.ts, vitest.config.mts): the import aliases that put the
// bridge behind the names a Gadget app imports, and the changes to Gadget's
// index.html.

import { resolve } from "node:path";
import type { Alias, Plugin } from "vite";

/**
 * Aliases of the backend. Action and lib files import Gadget's server module
 * by name; the bridge provides it. `rootDirectory` is the app's repository.
 */
export const bridgeServerAliases = (rootDirectory: string): Alias[] => {
  const fromRoot = (path: string) => resolve(rootDirectory, path);
  return [
    {
      find: /^gadget-server$/,
      replacement: fromRoot(
        "./cloudflare-bridge/worker/runtime/gadget-server.ts"
      ),
    },
    {
      find: /^gadget-server\/shopify$/,
      replacement: fromRoot(
        "./cloudflare-bridge/worker/runtime/gadget-server-shopify.ts"
      ),
    },
    // Action and lib code reports handled errors through "@sentry/node"; on
    // the Worker they go through its own Sentry client.
    {
      find: /^@sentry\/node$/,
      replacement: fromRoot("./cloudflare-bridge/worker/runtime/sentry-node.ts"),
    },
    // The app's own files, as the bridge imports them
    // (`bridge-app/settings`, `bridge-app/db/schema`,
    // `bridge-app/generated/...`).
    { find: /^bridge-app\//, replacement: `${fromRoot("./worker")}/` },
  ];
};

/**
 * Aliases of the admin app: Gadget's client packages, replaced by the
 * stand-ins in cloudflare-bridge/web/ that talk to the Worker, and App
 * Bridge's React package, wrapped so the app also runs outside the Shopify
 * admin. `gadgetAppSlug` is the name in `@gadget-client/<slug>`.
 */
export const bridgeClientAliases = (
  rootDirectory: string,
  gadgetAppSlug: string
): Alias[] => {
  const fromRoot = (path: string) => resolve(rootDirectory, path);
  return [
    // `web/...` absolute imports, as Gadget's own build resolves them.
    { find: /^web\//, replacement: `${fromRoot("./web")}/` },
    {
      find: /^@shopify\/app-bridge-react$/,
      replacement: fromRoot("./cloudflare-bridge/web/appBridgeReact.tsx"),
    },
    {
      find: /^@gadgetinc\/react\/auto\/polaris$/,
      replacement: fromRoot("./cloudflare-bridge/web/autoPolaris.tsx"),
    },
    {
      find: /^@gadgetinc\/react-shopify-app-bridge$/,
      replacement: fromRoot("./cloudflare-bridge/web/reactShopifyAppBridge.tsx"),
    },
    {
      find: /^@gadgetinc\/react$/,
      replacement: fromRoot("./cloudflare-bridge/web/react.tsx"),
    },
    {
      find: new RegExp(`^@gadget-client/${gadgetAppSlug}$`),
      replacement: fromRoot("./cloudflare-bridge/web/clientPackage.ts"),
    },
    {
      find: /^\.gadget\/client\/types$/,
      replacement: fromRoot("./cloudflare-bridge/web/clientPackage.ts"),
    },
  ];
};

/**
 * index.html is Gadget's page. For the Worker build it gets what Gadget's
 * platform would otherwise add, and loses what only Gadget serves:
 *
 *   - Shopify App Bridge, first in <head> and from Shopify's CDN, as Shopify
 *     requires for embedded apps. It reads the app's client id from the meta
 *     tag; the Worker writes the environment's id into it and adds
 *     window.gadgetConfig at request time
 *     (cloudflare-bridge/worker/http/adminPage.ts).
 *   - Gadget's reset stylesheet, performance script and config placeholder
 *     are removed; the page margin the stylesheet reset is set here.
 */
export const workerIndexHtml = (title: string): Plugin => ({
  name: "bridge:worker-index-html",
  transformIndexHtml: {
    order: "pre",
    handler: (html) => ({
      html: html
        .replace(
          /\s*<link\s+rel="stylesheet"\s+href="https:\/\/assets\.gadget\.dev\/[^"]*"\s*\/>/,
          ""
        )
        .replace(
          /\s*<script\s+src="https:\/\/assets\.gadget\.dev\/[^"]*"\s+defer\s*><\/script>/,
          ""
        )
        .replace(/\s*<!--GADGET_CONFIG-->/, "")
        .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
        // Without a doctype the browser renders in quirks mode.
        .replace(/^(?!\s*<!doctype)/i, "<!doctype html>\n"),
      tags: [
        {
          tag: "meta",
          attrs: { name: "shopify-api-key", content: "" },
          injectTo: "head-prepend",
        },
        {
          tag: "script",
          attrs: { src: "https://cdn.shopify.com/shopifycloud/app-bridge.js" },
          injectTo: "head-prepend",
        },
        {
          tag: "style",
          children: "html, body { margin: 0; }",
          injectTo: "head",
        },
      ],
    }),
  },
});

/**
 * The admin app reads `process.env.GADGET_PUBLIC_*`. One build serves every
 * environment, so each name maps to the value the Worker writes into the page
 * at request time (window.gadgetConfig.env, see
 * cloudflare-bridge/worker/http/adminPage.ts). For the admin app's bundle
 * only (`environments.client.define`).
 */
export const publicVariableDefines = (
  variableNames: string[]
): Record<string, string> =>
  Object.fromEntries(
    variableNames.map((name) => [
      `process.env.${name}`,
      `window.gadgetConfig.env.${name}`,
    ])
  );
