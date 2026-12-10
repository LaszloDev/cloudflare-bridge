# The data model on the Worker

For an agent or developer who writes or changes a model of an app that runs on the bridge. It covers the tables and how Shopify's webhooks fill them. `MIGRATION.md` says when in a migration this is done.

## The fixed structure

| What | Where | Owner |
|---|---|---|
| One Drizzle file per model: table, relations, rules | `worker/db/schema/models/<model>.ts`, re-exported by `models/index.ts` | The app; changed by hand |
| Infrastructure tables (jobs, tokens, webhook deliveries) | `cloudflare-bridge/worker/db/schema/infra.ts` | The runtime |
| The Shopify catalog: Shopify's resources, their fields and types, payload exceptions, nested resources | `cloudflare-bridge/worker/lib/shopify/catalog/resources/<model>.ts` | Shared by every app; extend it, do not fork it |
| Migrations | `worker/db/migrations`, written by `yarn cf:db:generate` | Generated from the model files |

The Gadget files (`api/models/<model>/schema.gadget.ts`) are read once, to write the model files. After that they have no effect.

## Writing a model file from `schema.gadget.ts`

1. **Table name:** snake_case of the model name (`shopifyOrder` → `shopify_order`).
2. **Shopify fields** (the `shopify.fields` block of a Shopify model): one column each. Take type and column name from the model's catalog entry. The column carries the key Shopify's payload uses. A field the catalog does not list: add it to the catalog, with its type from Shopify's API reference, then use it.
3. **The app's own fields** (the `fields` block): one column each, snake_case of the field name, typed after the Gadget type (`string`/`enum`/`richText` → text, `number` → real, `boolean` → integer boolean, `dateTime` → `timestampMs`, `json`/`file` → text JSON, `belongsTo` → `foreignId("<name>_id")` with an index and a relation).
4. **Property key:** the name the code uses for the field (Gadget's field name; `<field>Id` for a belongs-to). Only the column name is snake_case, so the app's code runs unchanged.
5. **`id`, `created_at`, `updated_at`:** every table has them, from `cloudflare-bridge/worker/db/columns.ts`.
6. **Rules** (`<model>Rules` export): `required`, `unique` and `defaults` from the Gadget validations, and `computed` for fields without a column. The tables carry no constraints; the runtime applies the rules when an action saves a record.
7. **Relations:** a `one()` for each belongs-to, a `many()` (or reverse `one()`) for each has-many / has-one, with a `relationName` when two links join the same pair of models.
8. Add the file to `models/index.ts`, run `yarn cf:db:generate`, then `yarn cf:test`. A test of the app that compares every model file with its `schema.gadget.ts` is worth writing early; the first app's caught most mistakes of this step.

## Rules that keep webhooks correct

- A webhook writes a payload key when the model has a column of that name. So **a column of the app's own must not carry a name Shopify uses in that resource's payload**. Check the catalog entry and a real payload before adding a column to a Shopify model.
- To stop storing a Shopify field, drop its column. To start storing one, add the column; rows written before stay empty until the resource is read from Shopify again.
- `shopify_created_at` / `shopify_updated_at` hold Shopify's times. `created_at` / `updated_at` say when the row was written here and are never set from a payload.
- A value that needs converting, a link whose id sits inside an object, and resources nested in a payload are declared in the catalog entry (`fromPayload`, `payloadPath`, `children`, `linked`), never in the model file.
- A Shopify field Gadget marked `fetchData: "onWebhook"` is in no payload. Give its resource a `fetchOnWebhook` function in the catalog that reads it from the Admin GraphQL API.
- A relation Gadget marked `fetchData: "onWebhook"` (a product's `media`, a collection's products) is a list of records in other models. The same function returns them as `linked` records (written first) and `owned` records (matched by one column among the owner's stored rows).
- The sync from Shopify (`cloudflare-bridge/worker/lib/shopify/sync/`) needs one source per model that has a list of its own. A model whose REST list has the webhook's shape needs four lines in `sources.ts`. `api.shopifySync.run` and `globalShopifySync` then work as before.
- After a change, `yarn cf:test payloadCoverage` shows in its snapshot which keys of Shopify's sample payloads the models store.
- D1 allows 100 columns per table. A model with more keeps the fields Shopify owns in `shopify_<resource>` and the app's own in `app_<resource>` with the same `id`. The runtime joins the two when the model exports both `<model>` and `<model>Ext`.
