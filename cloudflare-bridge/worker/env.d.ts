// Values that exist only on some deployments, so `wrangler types` cannot see
// them in wrangler.jsonc.
interface Env {
  /** Set per Preview at deploy time (`--var PREVIEW_NAME:<name>`). */
  PREVIEW_NAME?: string;
}
