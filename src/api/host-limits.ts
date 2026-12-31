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

// How many mails up to 2 MiB one body job holds at once, and how many bytes of them. A larger mail
// goes alone, straight to storage in pieces.
export const BODY_PROCESS_CONCURRENCY = 2;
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
} as const satisfies Record<Exclude<QueueFamily, "calendar">, ConsumerSettings>;

// A job over the mail port takes far longer than one in the tenant object, and all jobs of a batch
// share the 15 minutes of one consumer. So the jobs Worker takes one job at a time.
export const JOBS_CONSUMER_SETTINGS = {
  smtp: { maxBatchSize: 1, maxBatchTimeoutSeconds: 0, maxConcurrency: "Auto" },
  fanout: { maxBatchSize: 1, maxBatchTimeoutSeconds: 0, maxConcurrency: "Auto" },
  calendar: { maxBatchSize: 1, maxBatchTimeoutSeconds: 0, maxConcurrency: "Auto" },
} as const satisfies Partial<Record<QueueFamily, ConsumerSettings>>;

// One request for the text of a mail, or for a draft that quotes it, shares the isolate's 128 MB with
// the sync and send jobs of its tenant.
export const TEXT_MEMORY_BYTES = 12 * 1024 * 1024;

// Longer than a refresh takes, with a feed that hangs for 30 s.
export const CALENDAR_SECOND_DELIVERY_SECONDS = 60;

// A refresh downloads this many calendar feeds of a person before their turn to be stored. A larger
// feed is refused.
export const CALENDAR_READS_AT_ONCE = 2;
export const CALENDAR_FEED_MAX_BYTES = 2 * 1024 * 1024;

export const API_BODY_MAX_BYTES = 1024 * 1024;

// A call of an assistant can carry a file of 5 MiB as base64. The same as on a self-hosted server.
export const MCP_BODY_MAX_BYTES = 10 * 1024 * 1024;

// config.js tells the app to leave out a quote whose text and HTML take more than this as JSON. The
// rest of the request is for what the person writes, so that can be saved beside the largest quote.
export const QUOTE_MAX_BYTES = 768 * 1024;

// Workers rate limits count per period; wrangler.jsonc sets every ratelimits binding to this period.
export const RATE_LIMIT_PERIOD_SECONDS = 60;

export const MAX_MAIL_TEXT_BYTES = 8 * 1024 * 1024;
