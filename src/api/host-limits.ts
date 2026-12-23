import type { SqliteLimits } from "@remit/drizzle-service";
import type { QueueFamily } from "../queue/routing";

export const CLOUDFLARE_SQLITE_LIMITS: SqliteLimits = {
  maxBoundParameters: 100,
  searchMatchesPerRead: 8000,
  searchDocumentsPerWrite: 50,
};

// Workers Paid lets one invocation run up to 5 minutes of CPU; an export compresses a whole mailbox in one.
export const CPU_MS_PER_INVOCATION = 300_000;

// A body costs about 1 s of CPU, so 25 per job leaves headroom for large messages.
export const BODY_BATCH_SIZE = 25;

// An isolate has 128 MB and an in-flight body costs about 3-4x its size while it is parsed.
export const BODY_PROCESS_CONCURRENCY = 4;
export const BODY_PROCESS_BYTES_IN_FLIGHT = 32 * 1024 * 1024;

export type ConsumerConcurrency = number | "Auto";

export interface ConsumerSettings {
  readonly maxBatchSize: number;
  readonly maxBatchTimeoutSeconds: number;
  readonly maxConcurrency: ConsumerConcurrency;
}

export const CONSUMER_SETTINGS = {
  sync: { maxBatchSize: 1, maxBatchTimeoutSeconds: 0, maxConcurrency: 2 },
  body: { maxBatchSize: 1, maxBatchTimeoutSeconds: 0, maxConcurrency: 1 },
  mutation: { maxBatchSize: 10, maxBatchTimeoutSeconds: 0, maxConcurrency: "Auto" },
  smtp: { maxBatchSize: 1, maxBatchTimeoutSeconds: 0, maxConcurrency: "Auto" },
  fanout: { maxBatchSize: 10, maxBatchTimeoutSeconds: 0, maxConcurrency: "Auto" },
} as const satisfies Record<QueueFamily, ConsumerSettings>;

export const API_BODY_MAX_BYTES = 1024 * 1024;

// A draft is one SQLite row, at most 8 MiB, but memory runs out first: a save takes about 10 MB for
// each MiB of the request, and a busy tenant object already uses about 80 of the isolate's 128 MB.
export const DRAFT_BODY_MAX_BYTES = 2 * 1024 * 1024;

// config.js tells the app to leave out a quote whose text and HTML take more than this as JSON. The
// rest of a draft is for what the person writes, so that can be saved beside the largest quote.
export const QUOTE_MAX_BYTES = 1.5 * 1024 * 1024;

// Workers rate limits count per period; wrangler.jsonc sets every ratelimits binding to this period.
export const RATE_LIMIT_PERIOD_SECONDS = 60;
