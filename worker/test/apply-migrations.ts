import { applyD1Migrations, env } from "cloudflare:test";

// Runs before each test file: bring the local test database up to the current
// schema. Applying is idempotent.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
