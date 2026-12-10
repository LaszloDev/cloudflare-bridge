// The Cloudflare build: the admin SPA and the Worker (`yarn cf:build`,
// `yarn cf:dev`). The Gadget app keeps its own vite.config.mjs and
// index.html; nothing here changes what Gadget builds.

import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react-swc";
import { defineConfig } from "vite";

import {
  bridgeClientAliases,
  bridgeServerAliases,
  publicVariableDefines,
  workerIndexHtml,
} from "./cloudflare-bridge/build/vite";
import { bridgeConfig } from "./worker/bridge.config.mts";

const rootDirectory = fileURLToPath(new URL(".", import.meta.url));

/**
 * The `process.env.GADGET_PUBLIC_*` names the admin app reads. Each maps to
 * the value the Worker writes into the page at request time.
 */
const PUBLIC_VARIABLES = [
  "GADGET_PUBLIC_APP_ENV",
  "GADGET_PUBLIC_SHOPIFY_APP_URL",
  "GADGET_PUBLIC_SHOPIFY_APP_HANDLE",
  "GADGET_PUBLIC_SENTRY_DSN",
];

export default defineConfig({
  plugins: [workerIndexHtml(bridgeConfig.title), react(), cloudflare()],
  // For the admin app's bundle only. The Worker's bundle holds action and
  // lib code that reads the same names; there is no `window` there, and the
  // Worker sets them on `process.env` itself (cloudflare-bridge/worker/lib/sentry.ts).
  environments: {
    client: { define: publicVariableDefines(PUBLIC_VARIABLES) },
  },
  resolve: {
    alias: [
      // The bridge behind Gadget's server module (same as `alias` in
      // wrangler.jsonc, which Vite builds ignore).
      ...bridgeServerAliases(rootDirectory),
      // Stand-ins for Node packages the app's actions use and a Worker
      // cannot run as they are go here: one alias per package, to a file of
      // worker/standIns/ (MIGRATION.md, "Node packages").
      // The bridge behind Gadget's client packages.
      ...bridgeClientAliases(rootDirectory, bridgeConfig.gadgetAppSlug),
    ],
  },
});
