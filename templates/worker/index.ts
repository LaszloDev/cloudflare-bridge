// Deployable Worker entry (wrangler `main`). The bridge builds the Worker:
// HTTP routes, the queue consumer and the cron triggers, with this app's
// settings (worker/settings.ts), models (worker/db/schema/) and generated
// registries (worker/generated/).

export { default } from "../cloudflare-bridge/worker/entry";
