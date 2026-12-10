// What this app tells the bridge about itself (the types and what each entry
// means: cloudflare-bridge/worker/runtime/bridgeSettings.ts). The app's names
// are in worker/bridge.config.mts.
//
// This module is read by the bridge and imports from it, so nothing here may
// call bridge code while the module loads: an entry that needs it is a
// function (`computedFields`) or is called later (`jobs`).

import type { BridgeSettings } from "../cloudflare-bridge/worker/runtime/bridgeSettings";
import { staffDirectory } from "./staffDirectory";

export const settings: BridgeSettings = {
  // One entry per computed field of the app's models (the fields with a
  // `.gelly` file). cloudflare-bridge/worker/runtime/computed.ts has the
  // helper for `count(<has-many field>)`:
  //   <model>: { <field>: countOf("<field>", "<has-many field>") }
  computedFields: () => ({}),

  // One entry per field of type `file` in a `schema.gadget.ts`:
  //   <model>: { <field>: { publicAccess: <allowPublicAccess>, useCase: "<folder>" } }
  fileFields: {},

  // One entry per file of api/routes/ that anyone may call:
  //   "GET /<path>": "public"
  // A route that is not listed answers only requests Shopify's App Proxy
  // signed.
  routeAccess: {},

  // Only for a model that belongs to a shop without a `shop` field, when its
  // grant in accessControl/permissions.gadget.ts has no filter:
  //   <model>: [["<belongs-to field>", "shopId"]]
  tenancyPaths: {},

  // One entry per scheduler trigger of an action (`triggers: { scheduler }`
  // in its options). The same expression goes into `triggers.crons` of
  // wrangler.jsonc.
  //   "0 0 * * *": { action: "global:<actionName>" }
  schedules: {},

  // Jobs that are not actions. Most apps have none.
  jobs: {},

  // Job names (`global:<actionName>`) of actions that work on every shop
  // unless their params name one.
  jobsNeedingShopOnPreview: [],

  staff: staffDirectory,
};
