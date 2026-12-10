import { resolveEnvironmentName } from "../lib/environment";
import { logSafeErrorMessage } from "../runtime/logger";
import { forwardJobToPreview } from "./forward";
import { jobMessageSchema, type JobMessage } from "./message";
import { failJobOutOfDeliveries, isStillRunning, processJob } from "./process";
import { DEV_QUEUE, MAX_DELIVERIES } from "./queues";

const RETRY_DELAY_SECONDS = 30;

/**
 * Queue consumer. Runs only in the production deployment (and in local dev),
 * because Cloudflare delivers queue messages nowhere else. A batch holds one
 * message (`max_batch_size` in wrangler.jsonc), so every job has an
 * invocation, and the invocation's limits, to itself. It looks at which
 * queue a batch came from:
 *
 *   - the dev queue:  never run the job here; forward it to the Preview named
 *     in the message
 *   - the main queue: run the job here, if it is addressed to this deployment
 *
 * A job that an earlier attempt still holds is not run beside it: its message
 * is retried once that attempt has ended or counts as dead.
 *
 * Anything else is retried until the queue moves it to its dead-letter queue,
 * where it can be inspected. That includes failures a retry cannot fix (an
 * unknown Preview, a rejected signature): the dead-letter queue is where they
 * become visible.
 */
export async function handleQueueBatch(
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> {
  for (const queueMessage of batch.messages) {
    const parsed = jobMessageSchema.safeParse(queueMessage.body);
    if (!parsed.success) {
      console.error("Queue message is not a job", {
        queue: batch.queue,
        messageId: queueMessage.id,
      });
      queueMessage.retry({ delaySeconds: RETRY_DELAY_SECONDS });
      continue;
    }
    const jobMessage: JobMessage = parsed.data;

    if (batch.queue === DEV_QUEUE) {
      const outcome = await forwardJobToPreview(
        env,
        jobMessage,
        queueMessage.attempts
      );
      if (outcome.delivered) {
        queueMessage.ack();
      } else {
        console.error("Dev job was not delivered", {
          jobId: jobMessage.jobId,
          environment: jobMessage.environment,
          reason: outcome.reason,
        });
        // A Preview that still runs the job says when to come again.
        queueMessage.retry({
          delaySeconds: outcome.retryAfterSeconds ?? RETRY_DELAY_SECONDS,
        });
      }
      continue;
    }

    const ownEnvironment = resolveEnvironmentName(env);
    if (jobMessage.environment !== ownEnvironment) {
      console.error("Job is addressed to another environment", {
        jobId: jobMessage.jobId,
        environment: jobMessage.environment,
        ownEnvironment,
      });
      queueMessage.retry({ delaySeconds: RETRY_DELAY_SECONDS });
      continue;
    }

    const outcome = await processJob(env, jobMessage);
    if (outcome.ok) {
      queueMessage.ack();
    } else if (isStillRunning(outcome)) {
      console.error("Job is still running; its message is retried later", {
        jobId: jobMessage.jobId,
        action: jobMessage.action,
        retryAfterSeconds: outcome.retryAfterSeconds,
      });
      if (queueMessage.attempts >= MAX_DELIVERIES) {
        await failJobOutOfDeliveries(
          env,
          jobMessage.jobId,
          outcome.runningSince
        );
      }
      queueMessage.retry({ delaySeconds: outcome.retryAfterSeconds });
    } else {
      console.error("Job failed", {
        jobId: jobMessage.jobId,
        action: jobMessage.action,
        error: logSafeErrorMessage(outcome.error),
      });
      queueMessage.retry({ delaySeconds: RETRY_DELAY_SECONDS });
    }
  }
}
