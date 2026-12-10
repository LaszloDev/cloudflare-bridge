// The names of this app, for the bridge (the code that runs a Gadget app on a
// Cloudflare Worker). Data only: this file imports nothing, so the Worker,
// the build config and the Node scripts can all read it.

export const bridgeConfig = {
  /**
   * Short name of the app, lower case, letters and digits. Cookie names, the
   * signature header and the contexts of signed tokens are built from it, so
   * changing it later signs every session out and ends every signed link.
   */
  slug: "<app>",
  /** The app's name as people read it (sign-in page, page title). */
  title: "<App name>",
  /** `name` in wrangler.jsonc. Previews are `<preview>-<workerName>`. */
  workerName: "<worker-name>",
  /** The account's workers.dev subdomain: `<worker>.<subdomain>.workers.dev`. */
  workersSubdomain: "<subdomain>",
  /** Queue names, as created in Cloudflare and bound in wrangler.jsonc. */
  productionQueue: "<app>-jobs",
  devQueue: "<app>-jobs-dev",
  /** The Gadget app this one was (`@gadget-client/<slug>`, `<slug>.gadget.app`). */
  gadgetAppSlug: "<gadget-app-slug>",
  /** `database_name` of the D1 database in wrangler.jsonc. */
  databaseName: "<worker-name>",
  /**
   * The Previews of the Worker that are development environments: the ones
   * the import from Gadget may fill. Each has the name of the Gadget
   * environment it stands in for.
   */
  developmentPreviews: ["development"],
  /** The Preview the command-line tools use when none is named. */
  defaultPreview: "development",
  /** The store the command-line tools use when none is named. */
  defaultShopDomain: "<dev-store>.myshopify.com",
  /**
   * Global actions left out of the action registry, with the reason: they
   * cannot run outside Gadget (for example one that uses Gadget's client
   * library to reach another environment).
   */
  excludedGlobalActions: {} as Record<string, string>,
} as const;

export type BridgeConfig = typeof bridgeConfig;
