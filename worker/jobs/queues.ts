// Queue names, as created in Cloudflare and referenced in wrangler.jsonc.

import { bridgeConfig } from "bridge-app/bridge.config.mts";

/** Production jobs. Consumed and processed by the production deployment. */
export const PRODUCTION_QUEUE: string = bridgeConfig.productionQueue;

/**
 * Jobs sent by Previews. Consumed by the production deployment, which only
 * forwards each message to the Preview it names.
 */
export const DEV_QUEUE: string = bridgeConfig.devQueue;

/**
 * How often a queue delivers a message before it moves it to the dead-letter
 * queue: the first delivery plus `max_retries` (wrangler.jsonc).
 */
export const MAX_DELIVERIES = 4;
