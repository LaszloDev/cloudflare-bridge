# cloudflare-bridge

Runs a Gadget Shopify app on one Cloudflare Worker (Hono, D1, Queues, R2) without rewriting the app. The app's `api/` and `web/` stay as they were written for Gadget; the `cloudflare-bridge/` folder stands behind the names that code imports.

- **To move an app:** copy the `cloudflare-bridge/` folder into the app's repository and follow `cloudflare-bridge/MIGRATION.md`, step by step. It is written for an AI agent.
- **This file:** how it works, which file stands in for which part of Gadget, whether an app is a fit, and what behaves differently.
- **`cloudflare-bridge/docs/data-model.md`:** how a model file is written and how webhooks fill the tables.
- **`cloudflare-bridge/docs/templates/`:** the files an app writes itself, as a starting point.

State: the bridge has run one app. It is a folder to copy, not a package: a second app will show which parts need to change.

## Layout

| Folder in `cloudflare-bridge/` | Holds |
|---|---|
| `worker/` | The Worker: runtime behind `gadget-server`, HTTP layer, jobs, Shopify connection, accounts, the bridge's own tables |
| `web/` | Stand-ins for Gadget's client packages in the admin app |
| `scripts/` | Generators (action registry, permissions) and tools (import from Gadget, trace, probe) |
| `build/` | The import aliases and the index.html changes, for the app's Vite and Vitest configs |
| `docs/` | The data-model guide and `templates/`: starting points for the app's own files |

The folder sits at the root of the app's repository and is named `cloudflare-bridge`. The app's own Worker files are in `worker/`, beside it:

| App file | What it is |
|---|---|
| `worker/index.ts` | The Worker's entry: one line that exports the bridge's |
| `worker/bridge.config.mts` | The app's names |
| `worker/settings.ts` | The app's lists: computed fields, file fields, route access, schedules, staff directory |
| `worker/db/schema/models/` | One Drizzle file per model |
| `worker/db/migrations/` | Generated from the model files |
| `worker/generated/` | Action registry, route registry, permissions: generated from `api/` and `accessControl/` |
| `worker/standIns/` | Stand-ins for Node packages the app's actions use |
| `worker/tests/` | The app's tests |

The bridge reads the app's files through one import alias, `bridge-app/`, which points at `worker/`. No file of the bridge names an app; a test in the app keeps it that way.

## 1. The idea

The app's own code is not rewritten. `api/` (actions, models, routes, lib) and `web/` (the admin app) stay as they were written for Gadget. What changes is what stands behind the names that code imports:

- The backend imports `gadget-server` and `gadget-server/shopify`. A module alias points both names at files of the bridge. Node packages the backend uses and a Worker cannot run as they are (`@sentry/node` is covered here; an HTTP client or a WebAssembly engine are the app's to cover) are aliased the same way.
- The admin app imports `@gadget-client/<app>`, `.gadget/client/types`, `@gadgetinc/react`, `@gadgetinc/react/auto/polaris` and `@gadgetinc/react-shopify-app-bridge`. A build alias points them at a client shim that talks to one endpoint on the Worker. `@shopify/app-bridge-react` is aliased too, so the app also works outside the Shopify admin.
- Everything Gadget did without code (the database, the Shopify connection, webhooks, sync, background jobs, schedules, files, email, sign-in, permissions) is a part of the Worker that reads the same definitions Gadget read: the action files, `accessControl/permissions.gadget.ts`, the `.gelly` filters, `api/routes/`.

The Gadget app keeps running from the same branch while this is built. The Worker's files sit beside it and are listed in `.ignore`, so Gadget never sees them. That is what lets the two run side by side until the switch, with one Shopify dev app pointed at one side at a time.

The aliases are built by `build/vite.ts` and used in two places, one per tool that resolves imports: `vite.cf.config.ts` and `vitest.config.mts`. `wrangler.jsonc` lists the backend ones too (`alias`). `tsconfig.worker.json` has the two the type-checker needs (`paths`).

## 2. What Gadget gave, and what stands in for it

Paths in the middle column are inside `cloudflare-bridge/`, unless they are marked "the app's" or name a root file. Paths in the last column are the app's own, from the repository root. "App" in the last column means the app supplies that part: a setting, a model file or a generated file.

### Backend

| Gadget | Stands in | App supplies |
|---|---|---|
| `import { api, logger, connections, … } from "gadget-server"` | `worker/runtime/gadget-server.ts`, `gadget-server-shopify.ts`; `gadget-server-placeholders.generated.js` is generated per app with the registry | Nothing |
| Action lifecycle: `run`, `onSuccess`, `options`, `params`, `applyParams`, `save`, `deleteRecord`, `preventCrossShopDataAccess`, `record.changed()` | `worker/runtime/actions.ts`, `shim.ts`, `record.ts` | Nothing |
| Finding an action file by name | `scripts/generate-action-registry.mjs` → the app's `worker/generated/registry.generated.js` | `excludedGlobalActions` in `worker/bridge.config.mts`; the generated file |
| `api.<model>.findMany / create / update / upsert / bulk…`, `api.internal.<model>`, `api.<globalAction>()` | `worker/runtime/api.ts`, `query.ts`, `filter.ts`, `cursor.ts`, `write.ts`, `recordList.ts` | Nothing |
| `api.query(graphql)` | `worker/runtime/graphqlQuery.ts` (list queries only) | Nothing |
| The model definitions (`schema.gadget.ts`) | One Drizzle file per model in the app's `worker/db/schema/models/`, read by `worker/runtime/metadata.ts`; conventions in `worker/db/columns.ts`, described in `docs/data-model.md` | The model files |
| Validations and defaults | The `<model>Rules` export of a model file, read by `metadata.ts`; `shim.ts` checks required and unique when an action saves, `write.ts` fills defaults on every insert | The rules in each model file |
| Computed fields (`.gelly`) | `worker/runtime/computed.ts` | `computedFields` setting |
| File fields and their storage | `worker/runtime/files.ts`, `worker/lib/files/fileToken.ts`, `worker/http/fileRoutes.ts` (R2) | `fileFields` setting, an R2 bucket |
| `connections.shopify` (current shop, `setCurrentShop`, the Admin API client with retries) | `worker/runtime/connections.ts`, `worker/lib/shopify/adminClient.ts`, `shopifyApi.ts` | Nothing |
| App install and the stored token | `worker/lib/shopify/authorizeShop.ts`, `tokenExchange.ts`, `credentials.ts` | Nothing |
| The Shopify connector: webhooks into the mirror models | `worker/lib/shopify/webhooks/`, `worker/lib/shopify/catalog/` | The mirror model files it stores |
| `api.shopifySync.run`, `globalShopifySync`, nightly reconciliation | `worker/lib/shopify/sync/` | Nothing |
| `api.enqueue(...)` and background actions | `worker/jobs/`, `worker/runtime/jobBridge.ts`, the `jobs` table in `worker/db/schema/infra.ts` | `jobs` setting (only for jobs that are not actions), two queues |
| Scheduler triggers of actions | `worker/scheduled.ts` and `triggers.crons` in `wrangler.jsonc` | `schedules` setting and the same expressions in `wrangler.jsonc` |
| `api/routes/` (Fastify-style `request` / `reply`) | `worker/http/routes.ts`, `routeRegistry.generated.js` | `routeAccess` setting; the generated route registry |
| Shopify App Proxy and `currentAppProxy` | `worker/lib/shopify/appProxy.ts` | Nothing |
| `emails.sendMail(...)` | `worker/lib/email/sendMail.ts`, `previewRecipientGuard.ts` (Cloudflare Email Sending) | `staff` setting (who may get email from a Preview), `EMAIL_FROM` |
| `logger`, the log viewer | `worker/runtime/logger.ts`, `worker/lib/trace.ts`, `scripts/trace.mjs` | Nothing |
| Request context (the right `api` for the running request, at module level) | `worker/runtime/scope.ts`, `runtime.ts` | Nothing |
| `config` / environment variables | Worker vars and secrets; `config` is the Worker's `env` | Vars and secrets in `wrangler.jsonc` |
| Environments (development, production) | One Worker with named Previews: `worker/lib/environment.ts`, `worker/jobs/forward.ts`, `wrangler.jsonc` | Names in `worker/bridge.config.mts`, the `previews` block of `wrangler.jsonc` |
| Error reports from `@sentry/node` | `worker/runtime/sentry-node.ts`, `worker/lib/sentry.ts` | `PUBLIC_SENTRY_DSN` |

### Admin app

| Gadget | Stands in | App supplies |
|---|---|---|
| `@gadget-client/<app>` and `.gadget/client/types` | `web/client.ts`, `clientPackage.ts`, `transport.ts`, `dateWire.ts`, `fileUpload.ts` | `gadgetAppSlug` in `worker/bridge.config.mts` |
| `@gadgetinc/react` hooks | `web/react.tsx`, `livePolling.ts` | Nothing |
| `@gadgetinc/react/auto/polaris` | `web/autoPolaris.tsx` (`AutoTable`, `AutoForm`, `AutoInput`, `AutoSubmit`, with the props the first app used) | Nothing |
| `@gadgetinc/react-shopify-app-bridge` | `web/reactShopifyAppBridge.tsx` | `title` in `worker/bridge.config.mts` |
| Gadget's GraphQL API | One JSON endpoint, `POST /api/gadget`: `worker/http/gadgetRoutes.ts`, `worker/http/dateWire.ts` | Nothing |
| Access control (roles, tenancy filters) | `scripts/generate-permissions.mjs` → the app's `worker/generated/permissions.generated.ts`, applied by `gadgetRoutes.ts` and `tenancy.ts` | `tenancyPaths` setting; the generated permissions |
| The session of the embedded app | `worker/http/session.ts` (App Bridge session token) | Nothing |
| The page Gadget served, `window.gadgetConfig`, `GADGET_PUBLIC_*` values | `worker/http/adminPage.ts`, `vite.cf.config.ts` | The list of public variables in `vite.cf.config.ts` |
| Opening the app outside the Shopify admin | `worker/http/standaloneAuth.ts`, `worker/lib/shopify/staffSignIn.ts`, `standaloneSession.ts`, `web/standalone.ts`, `appBridgeReact.tsx` | `staff` setting |

### Tools

| Purpose | File | App supplies |
|---|---|---|
| Copy a development environment's records out of Gadget | `scripts/import-from-gadget.mjs`, `gadget-models.mjs` | `developmentPreviews` in `worker/bridge.config.mts` |
| See what one webhook, job or request set off | `scripts/trace.mjs` | Nothing |
| Signed test routes of a Preview (run a job, replay a webhook, start a sync) | `worker/app.ts` (`/api/internal/*`), `worker/lib/signature.ts` | `jobsNeedingShopOnPreview` setting |

## 3. Is your app a fit?

It is a close fit when the app is a Shopify app, embedded in the admin, with a React and Vite frontend that uses the Gadget hooks, and its backend is actions, routes and lib files in JavaScript or TypeScript.

Expect to build more yourself when the app uses one of these, because nothing stands in for it yet:

- Gadget's own user and session models (email and password or Google sign-in), or roles other than the Shopify staff role. The permissions generator reads one role, `shopify-app-users`.
- A connection other than Shopify (BigCommerce, OpenAI).
- A framework frontend (Remix, React Router in framework mode) served by Gadget.
- The field types vector, encrypted and password.
- Mutations or single-record queries through `api.query`, or callers outside the app that use Gadget's GraphQL API directly.
- More of the Auto components than `AutoTable`, `AutoForm`, `AutoInput` and `AutoSubmit`, or props of those four that the first app did not use.
- Shopify billing.
- Acting on Shopify's compliance webhooks. They are received and stored as records; deleting a customer's or a shop's data on request is not built. A public app must add it.

## 4. What behaves differently from Gadget

Know these before trusting the result.

**Database (D1, SQLite)**
- Ids and links are integers in the database and strings in code, as the app's code expects. Tables carry no foreign-key or uniqueness constraints; the runtime checks `required` and `unique` when an action saves and fills defaults on every insert. `api.internal` writes get the defaults but skip the two checks, and a write that bypasses the runtime bypasses all of it.
- A table holds at most 100 columns and a statement at most 100 bound values. Wide Shopify models are split in two tables with one id; the query and write layers handle both limits.
- Number range validations are not applied.
- Pages are keyset pages: stable under inserts, but a cursor belongs to the sort it was made for.

**Jobs and schedules**
- A job runs at most 15 minutes, one per invocation. Long actions must work in slices that queue the next slice.
- `api.enqueue` honours `startAt`; its queue name and retry options are ignored. Every job gets the same retries.
- Queue consumers and cron triggers run only on the Worker's top level. Previews get their jobs forwarded by it, so the top level must be deployed (as a router only) before a Preview can run jobs, and schedules do nothing until the top level carries a Shopify app.
- A job whose invocation died runs again on the queue's next delivery, once its 16-minute claim has passed. When no delivery is left it is marked failed. No sweeper exists beyond that: a job whose last delivery died stays "running" until retention removes the row.

**Admin app**
- `live: true` queries poll every 5 seconds while the tab is visible instead of receiving pushed changes.
- Dates travel marked in JSON and come back as `Date` objects; files travel as base64 inside the JSON request, with a size limit.
- The generated client types are gone. Records, filters and inputs are loosely typed until the app is typed against the Drizzle schema, and a type-check of `api/` and `web/` reports errors that the build does not.

**Shopify**
- Installation is Shopify-managed with token exchange. Offline tokens expire and are refreshed; a shop must open the app once in an environment before that environment can call Shopify for it.
- A webhook writes a payload key when the model has a column of that name. An app column must never share a name with a key of that resource's payload.
- Fields Gadget fetched on a webhook (`fetchData: "onWebhook"`) need a fetch function in the catalog. Topics without handling are stored and marked skipped, and kept until retention removes them.
- One dev app can point at Gadget or at the Worker, not both. The side it leaves gets no webhooks.

**Environments**
- All Previews share one dev database and one dev bucket. Code that acts "for every shop" must check that the shop authorized this environment.
- A Preview never emails anyone but staff: other recipients are replaced by the signed-in tester or dropped. Setting up the sender domain: `cloudflare-bridge/MIGRATION.md`, step 9.
- Values that differ per environment are passed at deploy time, not built in. One build serves every environment.

**Node packages**
- The Worker runs with `nodejs_compat`, which covers most packages. What it does not cover gets a stand-in file behind an alias. WebAssembly must ship as a `.wasm` file of the Worker; a package that compiles it from text at load time needs a build step that writes the binary to a file and an alias to it (`MIGRATION.md`, "Node packages").
