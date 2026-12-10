import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

import { bridgeServerAliases } from "./cloudflare-bridge/build/vite";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "worker/db/migrations")
  );

  return {
    test: {
      projects: [
        // Worker tests run inside the Workers runtime with a real (local) D1
        // database and queue. Bindings are declared here, not read from
        // wrangler.jsonc, so tests never depend on deployed resources.
        {
          plugins: [
            cloudflareTest({
              main: "./worker/index.ts",
              miniflare: {
                compatibilityDate: "2026-11-01",
                compatibilityFlags: ["nodejs_compat"],
                d1Databases: { DB: "<app>-test" },
                queueProducers: { JOBS: { queueName: "<app>-jobs" } },
                r2Buckets: { FILES: "<app>-test-files" },
                bindings: {
                  ENVIRONMENT: "local",
                  SHOPIFY_API_KEY: "test-api-key",
                  SHOPIFY_API_VERSION: "2026-10",
                  SHOPIFY_API_SECRET: "test-shopify-secret",
                  QUEUE_FORWARD_SECRET: "test-forward-secret",
                  PREVIEW_URL_TEMPLATE:
                    "https://{name}-<worker-name>.example.workers.dev",
                  APP_URL: "https://app.example.com",
                  TEST_MIGRATIONS: migrations,
                },
              },
            }),
          ],
          resolve: {
            alias: [
              // The bridge behind the platform's server module, as in the
              // real build.
              ...bridgeServerAliases(import.meta.dirname),
            ],
          },
          test: {
            name: "worker",
            include: ["worker/**/*.test.ts", "cloudflare-bridge/**/*.test.ts"],
            setupFiles: ["./cloudflare-bridge/worker/test/apply-migrations.ts"],
          },
        },
      ],
    },
  };
});
