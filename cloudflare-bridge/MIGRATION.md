# Moving a Gadget Shopify app onto the bridge

Instructions for an AI agent that works in the repository of a Gadget Shopify app. The goal: the app runs on one Cloudflare Worker, with `api/` and `web/` unchanged, while the Gadget app keeps running from the same branch until the owner switches.

Read the bridge's README first (the front page of the bridge repository): section 3 says whether the app is a fit, section 4 what will behave differently. Tell the owner about every point of those two sections that applies to their app before you start.

State of the bridge: it has run one app, a large one. Expect to find things the first app did not use. When a step fails because the bridge lacks something, say so in your report; do not work around it inside `api/` or `web/`.

## Rules

1. **Do not change the Gadget app.** `api/`, `web/`, `accessControl/`, `extensions/`, `settings.gadget.ts`, `index.html`, `vite.config.mjs` and the existing `shopify.app*.toml` files stay as they are. Three Gadget files get additions only: `.ignore` (new lines), `tsconfig.json` (new entries in `exclude`; it must stay strict JSON, without comments) and `package.json` (new dependencies and `cf:*` scripts; never add `"type": "module"`, never change what is there).
2. **Do not change files inside `cloudflare-bridge/`** to fit the app. What the app needs goes into `worker/`. If the bridge itself must change, make that change apart from the app's work and report it, so it can go back to the bridge's own repository.
3. **Work on a development environment only.** Never release a Shopify config of the production app, never deploy the Worker's top level with a Shopify client id, never run a production migration, never read or write production data. Those are steps of the switch, and the owner does them or asks for them by name.
4. **Secrets never go into a file of the repository or into the chat.** They are set with Wrangler. Ask the owner to set them, or use the secret tool your session has.
5. **Each step ends with a check.** Do not start the next step before the check passes. Stop and report when a check fails and the cause is not in the app's own files.

## What the owner must provide

Ask for these before step 2. None of them can be made up.

| Needed | For |
|---|---|
| A Cloudflare account, its account id, and an API token that can edit Workers, D1, Queues and R2 | Everything |
| The account's workers.dev subdomain | Preview addresses |
| Which Gadget development environment to move first, and its Shopify app (the `shopify.app.<environment>.toml` of the repository) | Steps 6 to 9 |
| The client secret of that Shopify app | Step 6 |
| A Gadget API key for that environment | The data import, step 7 |
| A decision: accounts with password and API keys, yes or no (the bridge's README, "Opening the app outside the Shopify admin") | Step 6 |
| A sender address on a domain of the Cloudflare account, when the app sends email (the agent switches Email Sending on with `wrangler`) | Step 9 |

## Steps

### 1. Inventory

Write down, from the repository:

- Models: every folder of `api/models/`. Mark the Shopify ones (name starts with `shopify`), and for each model its fields of type `file` and its computed fields (a `.gelly` file beside the schema).
- Actions: model actions and global actions (`api/actions/`). Mark each action with a scheduler trigger (`triggers: { scheduler: ... }` in its `options`) and the expression.
- Routes: every file of `api/routes/`, and who calls it (the storefront through the App Proxy, Shopify itself, a link in an email, the admin app).
- Permissions: the roles in `accessControl/permissions.gadget.ts`. The bridge reads one role, `shopify-app-users`.
- Packages the backend imports that need Node: search `api/` for imports of HTTP clients, PDF or image libraries, anything with native code or WebAssembly.
- Packages the admin app imports from Gadget, and which Auto components it uses.
- Environment variables the code reads (`process.env.*`, `config.*`).

**Check:** nothing in the inventory is on the "not covered" list of the bridge's README, section 3, or the owner has agreed to how each such point is handled.

### 2. The Worker beside the app

1. Add the dependencies the bridge needs to `package.json`. Versions the first app runs on:

   | Kind | Packages |
   |---|---|
   | `dependencies` | `hono` ^4.13, `drizzle-orm` ^0.45, `zod` ^4, `@shopify/shopify-api` 15.1, `@sentry/cloudflare` ^11, `better-auth` 1.7.27, `@better-auth/api-key` 1.7.27, `@better-auth/core` 1.7.27 |
   | `devDependencies` | `wrangler` 4.170.0, `@cloudflare/vite-plugin` ^1.70, `@cloudflare/vitest-plugin` 1.8.3, `vite` ^7.2, `vitest` ^4.1, `@vitejs/plugin-react-swc` ^3.7, `drizzle-kit` ^0.31, `typescript` ^5.8 |

   Keep a version the app already has when it is newer.
2. Copy from `docs/templates/`, as its `README.md` lists: `worker/index.ts`, `worker/bridge.config.mts`, `worker/settings.ts`, `worker/clientTypes.ts`, `worker/db/schema/index.ts`, `worker/db/schema/models/index.ts`, `wrangler.jsonc`, `vite.cf.config.ts`, `vitest.config.mts`, `drizzle.config.ts`, the three `tsconfig.*.json`, `.dev.vars.example`.
3. Fill `worker/bridge.config.mts`. Choose `slug` once: sessions and signed links depend on it.
4. Add the lines of `docs/templates/ignore.txt` to `.ignore`.
5. Add to `exclude` of `tsconfig.json`: `"dist"`, `"worker"`, `"cloudflare-bridge"`, `"vite.cf.config.ts"`, `"vitest.config.mts"`, `"drizzle.config.ts"`.
6. Merge `docs/templates/package.scripts.json` into `scripts` of `package.json`.
7. Add to `.gitignore`: `dist/`, `.wrangler/`, `.dev.vars*` with `!.dev.vars.example`, `worker-configuration.d.ts`, `*.tsbuildinfo`.
8. Create the Cloudflare resources and write their names and ids into `wrangler.jsonc`:

   ```
   wrangler d1 create <worker-name>
   wrangler d1 create <worker-name>-dev
   wrangler queues create <app>-jobs
   wrangler queues create <app>-jobs-dlq
   wrangler queues create <app>-jobs-dev
   wrangler queues create <app>-jobs-dev-dlq
   wrangler r2 bucket create <worker-name>-files
   wrangler r2 bucket create <worker-name>-files-dev
   ```

   Leave `SHOPIFY_API_KEY` of the top level empty. In the app's copy, leave out `routes`, `send_email` and the R2 blocks when the app has no custom domain yet, sends no email, or has no file field; each can be added back later from the template.

**Check:** the Gadget app is untouched: `git status` shows changes only in the files named above, and `ggt` (or the owner) confirms the Gadget environment still builds. The staff directory and the models are still missing, so the Worker does not build yet.

### 3. Data model

1. Write one model file per model into `worker/db/schema/models/`, by `docs/data-model.md`. Start with `shopifyShop`, `shopifySync`, `shopifyGdprRequest` (the bridge needs these three), then the other Shopify models the app has, then the app's own.
2. For a Shopify model, take the Shopify fields from its entry in `cloudflare-bridge/worker/lib/shopify/catalog/resources/`. A model the catalog does not know needs a catalog entry first: that is a change to the bridge (rule 2).
3. The catalog holds more Shopify models than most apps store. Not tried yet: an app with fewer. If the build, a test or a webhook fails on a model the app does not have, remove that resource from `cloudflare-bridge/worker/lib/shopify/catalog/index.ts` and from `sync/sources.ts`, and report it.
4. Add every model file to `models/index.ts`.
5. Write `worker/staffDirectory.ts` from the template. The bridge needs a list of the people who use the app: one record per Shopify staff member and shop, with email and name. Use the app's model for it when it has one; otherwise add a model file for one (it needs no Gadget model).
6. Run `yarn cf:db:generate`. It writes the first migration.

**Check:** `yarn cf:typegen` then `yarn cf:test models` passes (`worker/db/schema/models.test.ts` of the bridge checks every model file against the conventions and the migrated database).

### 4. Runtime

1. Fill `excludedGlobalActions` in `worker/bridge.config.mts` with the global actions that cannot run outside Gadget (they use Gadget's client library against another environment, or a Gadget-only API).
2. Run `yarn cf:registry` and `yarn cf:permissions`. They write `worker/generated/`. Run them again whenever an action file, a route file or the permissions file changes.
3. Fill `worker/settings.ts`:
   - `computedFields`: one entry per `.gelly` field file, rewritten as a query. `cloudflare-bridge/worker/runtime/computed.ts` has the helper for a count of a has-many.
   - `fileFields`: one entry per field of type `file`.
   - `routeAccess`: `"public"` for every route that is not called through the App Proxy.
   - `tenancyPaths`: usually empty. A model needs an entry when its grant in the permissions file is `true`, it has no `shop` field, and its records still belong to one shop.
   - `schedules`: one entry per scheduler trigger from the inventory, and the same expression in `triggers.crons` of `wrangler.jsonc`.
   - `jobsNeedingShopOnPreview`: the scheduled actions that work on every shop.
4. Node packages: for each package from the inventory, run the build (`yarn cf:build`). `nodejs_compat` covers most. For one that fails, write a small file in `worker/standIns/` that exports what the app's code uses of it, built on `fetch` or Web APIs, and add an alias from the package name to that file in `vite.cf.config.ts`, `vitest.config.mts` and `wrangler.jsonc`. WebAssembly must be a `.wasm` file the build imports; a package that compiles it from text at load time needs a build step that writes the binary to a file.

**Check:** `yarn cf:typecheck` and `yarn cf:build` pass. Write a first test of the app in `worker/tests/` that runs one of its model actions and one global action through the runtime, and make it pass.

### 5. First Preview

1. The Previews get their jobs from the Worker's top level, which only routes them. It must be deployed once, without a Shopify app: `wrangler deploy` with `SHOPIFY_API_KEY` empty. **This is the owner's call**: ask before you run it.
2. Set the secrets. For the top level: `wrangler secret put QUEUE_FORWARD_SECRET`. For the Preview, each with `wrangler preview secret put <NAME> --name <preview>`: `QUEUE_FORWARD_SECRET` (same value), `SHOPIFY_API_SECRET`, and when wanted `BETTER_AUTH_SECRET`, `AUTH_ADMIN_EMAILS`, `AGENT_API_KEY`.
3. Apply the migrations to the dev database: `yarn cf:db:migrate:dev`.
4. Add a `cf:deploy:<preview>` script for the environment and run it.

**Check:** `GET https://<preview>-<worker-name>.<subdomain>.workers.dev/api/health` answers `"status": "healthy"`, the right environment name, and `true` for each secret that was set.

### 6. Shopify connection

1. Write `shopify.app.<environment>-cloudflare.toml` from the template: the same app as the environment's Gadget config, pointed at the Preview. Add it to `.ignore`.
2. Releasing it (`shopify app deploy --config <environment>-cloudflare`) moves the app's address and webhooks from Gadget to the Worker; the Gadget environment then gets no webhooks until its own config is released again. **This is the owner's call**: ask before you run it.
3. The owner opens the app once in the development store. The Worker exchanges the session token and stores the shop.

**Check:** the app's page loads inside the Shopify admin without an error, and the dev database has a row in `shopify_shop` and one in `shopify_credentials`.

### 7. Admin app against real data

1. Import the development environment's records: `yarn cf:import:gadget-dev --environment <environment> --dry-run`, read what it would do, then without `--dry-run`. It needs `GADGET_API_KEY_<ENVIRONMENT>` and `QUEUE_FORWARD_SECRET` in the environment of the shell.
2. Open every page of the admin app. Fix what fails in `worker/` (a computed field, a tenancy path, a stand-in), never in `web/`.

**Check:** every page of the admin app loads and shows the imported data. List the pages you could not open, with the reason.

### 8. Webhooks and sync

1. Cause a change in the development store (edit a product) and look at what arrived: `node cloudflare-bridge/scripts/trace.mjs --failed`, then `node cloudflare-bridge/scripts/trace.mjs <webhook id>`.
2. Run a sync as a dry run through the signed test route (`/api/internal/shopify/sync`, see `worker/app.ts`) and compare its counts with what Gadget holds. Then let it write.

**Check:** no failed delivery for a topic the app stores, and a dry-run sync of a model reports no difference right after a real sync of it.

### 9. Jobs, schedules, routes, files, email

In the order the app depends on them. For each: run it once on the Preview through its real entry (an action that queues a job, a storefront page that calls a route through the App Proxy, an upload, an action that sends email) and read its trace. Schedules do not fire on a Preview: run each scheduled action once through `/api/internal/jobs/run-now`, with a `shopId` where the action takes one.

**Check:** each item of the inventory's actions-with-trigger, routes and file fields has run once on the Preview, or is listed as not run with the reason.

#### Email

`emails.sendMail(...)` in `api/` runs unchanged: the bridge sends the same message (`to`, `cc`, `bcc`, `from`, `replyTo`, `subject`, `html`, `text`, `attachments`) with Cloudflare Email Sending, through the `EMAIL` binding (`cloudflare-bridge/worker/lib/email/sendMail.ts`). No other email service and no API key is needed. Code that renders the HTML (a template library the app already uses) stays the app's own.

An app that sends no email skips this part. Its own `wrangler.jsonc` then leaves out the `send_email` blocks and `EMAIL_FROM`, because the binding needs a sender address the app does not have. Nothing is removed from the bridge: `emails.sendMail` stays, and the app can send email later by adding the two entries back from `docs/templates/wrangler.jsonc` and doing the steps below.

1. The owner chooses the sender address, for example `no-reply@<domain>`. The domain must be a zone of the same Cloudflare account. Then switch Email Sending on for it, from the command line; the dashboard is not needed:
   - `wrangler email sending list` shows the domains that have it. When the domain is listed as enabled, nothing is left to do.
   - `wrangler email sending enable <domain>` switches it on and adds the DNS records that sign the email. `wrangler email sending dns get <domain>` shows them.
   - `wrangler email sending send --from <sender> --to <own address> --subject test --text test` sends one email without the Worker, to see that the domain works.

   Without this step every send fails with a message that says so.
2. In `wrangler.jsonc`, at the top level and in each Preview: set `EMAIL_FROM` (`<App name> <no-reply@<domain>>`) and the same address in `allowed_sender_addresses` of the `send_email` binding. The binding refuses every other sender, so an action that passes its own `from` needs that address listed too.
3. Deploy the Preview and run one action that sends email, signed in as a staff member. Read the trace: it names the recipients the email was withheld from.

On a Preview and in local dev only staff get email (`previewRecipientGuard.ts`): an address that is not in the staff directory is replaced by the signed-in tester, and the subject says who it was meant for (`[to: customer@example.com] …`). With nobody signed in (schedule, webhook, job) that recipient gets nothing. Production sends to everyone. Emails Shopify sends itself (order invoice, customer notifications) do not pass through the bridge.

**Check:** one email of each kind the app sends has arrived in the tester's inbox from the Preview, with its attachments, or is listed as not sent with the reason.

### 10. Second environment, then production

Not part of this document's work. Report to the owner that the development environment runs, and list what the switch needs: a second Preview for another environment, the production data import, the production address and secrets, releasing the production Shopify config, and stopping Gadget's scheduler triggers so no action runs twice.

## Who makes what

| File | Made by |
|---|---|
| `worker/db/schema/models/*.ts`, `worker/settings.ts`, `worker/clientTypes.ts`, `worker/staffDirectory.ts`, `worker/bridge.config.mts`, `worker/standIns/*`, `worker/tests/*` | The agent, by hand |
| `worker/db/migrations/*` | `yarn cf:db:generate` |
| `worker/generated/*` | `yarn cf:registry`, `yarn cf:permissions` |
| `worker/index.ts`, `worker/db/schema/index.ts`, `drizzle.config.ts`, `tsconfig.*.json` | Copied from `docs/templates/`, unchanged |
| `wrangler.jsonc`, `vite.cf.config.ts`, `vitest.config.mts`, `.dev.vars.example`, `shopify.app.<environment>-cloudflare.toml` | Copied from `docs/templates/`, then filled |
| `worker-configuration.d.ts` | `yarn cf:typegen`; not committed |

## Traps the first app met

- **A column named like a Shopify payload key.** A webhook writes every payload key that has a column of that name. An app field on a Shopify model must not share a name with a key of that resource's payload.
- **Tables wider than 100 columns.** D1's limit. A wide Shopify model is split in two tables with one id (`docs/data-model.md`).
- **`settings.ts` runs bridge code while it loads.** The bridge and the settings import each other. An entry built with bridge code must be a function, as `computedFields` is.
- **Type errors in `api/` and `web/`.** Gadget's generated types are gone, so records and inputs are loosely typed. `yarn cf:typecheck` covers the Worker's files, not `api/` or `web/`; the build is the check for those.
- **Actions that run longer than a job may.** A job gets 15 minutes. An action that needs more must work in slices, each queuing the next. That is a change to the action, in `api/`: ask the owner, because the same file runs on Gadget until the switch.
- **Code that acts "for every shop".** All Previews share one dev database. Such code must check that the shop authorized the running environment (`findCredentialsByDomain` in `cloudflare-bridge/worker/lib/shopify/credentials.ts`).
- **A Preview emails only staff.** Other recipients are replaced by the signed-in tester or dropped. That is intended.

## Taking a newer bridge

Replace the whole `cloudflare-bridge/` folder with the newer one. Then: `yarn cf:registry`, `yarn cf:permissions`, `yarn cf:db:generate` (the bridge's own tables may have changed; a new migration is then written), `yarn cf:typecheck`, `yarn cf:test`. Compare the app's copies of the templates with the new templates and take over what changed.

## Report

End with a list, one line per step: passed, blocked by a named cause, or not attempted with the reason. Then the points the owner must decide, and every place where the bridge itself had to change.
