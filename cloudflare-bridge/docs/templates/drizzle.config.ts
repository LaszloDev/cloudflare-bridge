import { defineConfig } from "drizzle-kit";

// Drizzle is the source of truth for the D1 schema. `yarn cf:db:generate`
// writes SQL migrations into worker/db/migrations; Wrangler applies them
// (`yarn cf:db:migrate:*`).
export default defineConfig({
  dialect: "sqlite",
  schema: "./worker/db/schema/index.ts",
  out: "./worker/db/migrations",
});
