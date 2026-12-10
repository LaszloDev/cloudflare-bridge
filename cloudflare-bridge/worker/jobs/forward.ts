import { z } from "zod";

import { isValidPreviewName } from "../lib/environment";
import { SIGNATURE_HEADER, signBody } from "../lib/signature";
import { jobMessageSchema, type JobMessage } from "./message";

/** Path on a Preview that accepts a forwarded job. */
export const FORWARDED_JOB_PATH = "/api/internal/jobs/run";

/**
 * How long production waits for a Preview to finish a job. The Preview runs
 * the job inside this request, and the request is the whole of the consumer's
 * invocation (one message per batch), which the platform ends after 15
 * minutes: the wait stops before that, so that the consumer itself still
 * retries the message.
 */
export const FORWARD_TIMEOUT_MS = 14 * 60 * 1000;

/**
 * The body of a forwarded job: the queue message, and which delivery of it
 * this is (1 for the first). The count is optional, so that a consumer and a
 * Preview of different builds still understand each other; the Preview's
 * check of the message itself ignores keys it does not know.
 */
export const forwardedJobSchema = jobMessageSchema.extend({
  deliveryAttempt: z.number().int().positive().optional(),
});

export type ForwardedJob = z.infer<typeof forwardedJobSchema>;

/** A Preview answers with this status when an earlier attempt holds the job. */
export const JOB_STILL_RUNNING_STATUS = 409;

export type ForwardOutcome =
  | { delivered: true }
  | {
      delivered: false;
      reason: string;
      /** Set when the Preview still runs the job and said when to return. */
      retryAfterSeconds?: number;
    };

const retryAfterSecondsOf = async (
  response: Response
): Promise<number | undefined> => {
  if (response.status !== JOB_STILL_RUNNING_STATUS) return undefined;
  try {
    const answer = (await response.json()) as { retryAfterSeconds?: unknown };
    return typeof answer.retryAfterSeconds === "number" &&
      answer.retryAfterSeconds > 0
      ? answer.retryAfterSeconds
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Hand a dev job to the Preview it names. Cloudflare never delivers queue
 * messages to a Preview, so the production consumer calls the Preview's URL
 * with a signed request and the Preview runs the job inside that request.
 * `deliveryAttempt` is the queue's count of deliveries of the message: the
 * Preview needs it to know the last one (the Preview's database is out of
 * reach from here).
 */
export async function forwardJobToPreview(
  env: Env,
  message: JobMessage,
  deliveryAttempt?: number
): Promise<ForwardOutcome> {
  if (!isValidPreviewName(message.environment)) {
    return {
      delivered: false,
      reason: `Invalid Preview name "${message.environment}"`,
    };
  }
  if (!env.QUEUE_FORWARD_SECRET) {
    return { delivered: false, reason: "QUEUE_FORWARD_SECRET is not set" };
  }

  const previewUrl =
    env.PREVIEW_URL_TEMPLATE.replace("{name}", message.environment) +
    FORWARDED_JOB_PATH;
  const forwardedJob: ForwardedJob =
    deliveryAttempt === undefined ? message : { ...message, deliveryAttempt };
  const body = JSON.stringify(forwardedJob);

  let response: Response;
  try {
    response = await fetch(previewUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SIGNATURE_HEADER]: await signBody(env.QUEUE_FORWARD_SECRET, body),
      },
      body,
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      delivered: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  if (response.ok) return { delivered: true };
  return {
    delivered: false,
    reason: `Preview "${message.environment}" answered ${response.status}`,
    retryAfterSeconds: await retryAfterSecondsOf(response),
  };
}
