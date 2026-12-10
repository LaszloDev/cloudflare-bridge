# Templates

The files an app writes itself, as a starting point. `MIGRATION.md` (one folder up) says when each one is copied and what to fill in. Copy a file to the same path in the app's repository, then replace every `<...>` placeholder.

| Template | Goes to | Fill in |
|---|---|---|
| `worker/index.ts` | `worker/index.ts` | Nothing |
| `worker/bridge.config.mts` | `worker/bridge.config.mts` | Every value |
| `worker/settings.ts` | `worker/settings.ts` | Every list |
| `worker/clientTypes.ts` | `worker/clientTypes.ts` | The type names `web/` imports from the Gadget client package |
| `worker/staffDirectory.ts` | `worker/staffDirectory.ts` | The model and its field names |
| `worker/db/schema/index.ts` | `worker/db/schema/index.ts` | Nothing |
| `worker/db/schema/models/index.ts` | `worker/db/schema/models/index.ts` | One line per model file |
| `wrangler.jsonc` | `wrangler.jsonc` | Names, ids, crons, vars |
| `vite.cf.config.ts` | `vite.cf.config.ts` | The public variables the admin app reads |
| `vitest.config.mts` | `vitest.config.mts` | Names of the test bindings |
| `drizzle.config.ts` | `drizzle.config.ts` | Nothing |
| `tsconfig.worker.json`, `tsconfig.node.json`, `tsconfig.app.json` | Repository root | Nothing |
| `dev.vars.example` | `.dev.vars.example` | The app's own secrets |
| `ignore.txt` | Added to `.ignore` | Nothing |
| `package.scripts.json` | Merged into `scripts` of `package.json` | Names, one deploy script per Preview |
| `shopify.app.cloudflare.toml` | `shopify.app.<environment>-cloudflare.toml` | Copied values of the Gadget config, the Worker's address |
