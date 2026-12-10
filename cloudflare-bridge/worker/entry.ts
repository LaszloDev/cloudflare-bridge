// Deployable Worker entry (wrangler `main`): HTTP routes, the queue consumer
// and the cron triggers. Wrapped by Sentry, which reports what no handler
// caught and sends the reports before the invocation ends.

import * as Sentry from "@sentry/cloudflare";

import app from "./app";
import { handleQueueBatch } from "./jobs/consumer";
import { publishPublicVariables, sentryOptionsOf } from "./lib/sentry";
import { handleScheduled } from "./scheduled";

export default Sentry.withSentry(sentryOptionsOf, {
  fetch(request, env, context) {
    publishPublicVariables(env);
    return app.fetch(request, env, context);
  },
  async queue(batch, env) {
    publishPublicVariables(env);
    await handleQueueBatch(batch, env);
  },
  async scheduled(controller, env) {
    publishPublicVariables(env);
    await handleScheduled(controller, env);
  },
} satisfies ExportedHandler<Env>);
