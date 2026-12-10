import { z } from "zod";

/**
 * The body of every queue message. `environment` says which deployment must
 * run the job: "production", "local", or a Preview name.
 */
export const jobMessageSchema = z.object({
  jobId: z.string().min(1),
  environment: z.string().min(1),
  action: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
  /** The trace the job belongs to (cloudflare-bridge/worker/lib/trace.ts). */
  traceId: z.string().min(1).optional(),
});

export type JobMessage = z.infer<typeof jobMessageSchema>;
