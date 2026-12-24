import {
  CONSUMER_SETTINGS,
  CPU_MS_PER_INVOCATION,
  JOBS_CONSUMER_SETTINGS,
} from "../src/api/host-limits.ts";
import {
  CALENDAR_FAMILY,
  DEAD_LETTER_SUFFIX,
  MAX_RETRIES,
  queueFamilyOf,
} from "../src/queue/routing.ts";
import {
  JOBS_WRANGLER_CONFIG,
  readJsonc,
  SYNC_WRANGLER_CONFIG,
  WRANGLER_CONFIG,
} from "./wrangler-config.mjs";

const config = readJsonc(WRANGLER_CONFIG);
const families = [...Object.keys(MAX_RETRIES), DEAD_LETTER_SUFFIX];
const sync = readJsonc(SYNC_WRANGLER_CONFIG);
const jobs = readJsonc(JOBS_WRANGLER_CONFIG);
const consumersOf = (scope) => scope.queues?.consumers ?? [];
// A Worker beside the app Worker takes every queue its config lists, and the app Worker the rest.
const beside = ({ limits, queues: { consumers } }, elsewhere = []) => [
  { limits, ratelimits: config.ratelimits },
  [
    ...consumersOf(config).filter(({ queue }) => !consumers.some((taken) => taken.queue === queue)),
    ...consumers,
    ...elsewhere,
  ],
];
// Every deployment has the jobs Worker, and there the calendar queue is always consumed.
const calendar = consumersOf(jobs).filter(({ queue }) => queueFamilyOf(queue) === CALENDAR_FAMILY);
// Each scope is what one deployment consumes, over the Workers in it.
const scopes = [
  ["top level", config, [...consumersOf(config), ...calendar]],
  ["the sync Worker", ...beside(sync, calendar)],
  ["the jobs Worker", ...beside(jobs)],
  ...Object.entries(config.env ?? {}).map(([name, scope]) => [
    `env.${name}`,
    scope,
    [...consumersOf(scope), ...consumersOf(sync.env[name] ?? {}), ...calendar],
  ]),
];

const rateLimitNames = (config.ratelimits ?? [])
  .map((entry) => entry.name)
  .sort()
  .join(", ");
const problems = [];
const checked = new Set();
for (const [scope, { limits, ratelimits }, consumed] of scopes) {
  const rateLimits = (ratelimits ?? [])
    .map((entry) => entry.name)
    .sort()
    .join(", ");
  if (rateLimits !== rateLimitNames) {
    problems.push(
      `${scope}: ratelimits binds [${rateLimits}], the top level binds [${rateLimitNames}]`,
    );
  }
  const cpuMs = (limits ?? config.limits)?.cpu_ms;
  if (cpuMs !== CPU_MS_PER_INVOCATION) {
    problems.push(
      `${scope}: limits.cpu_ms is ${cpuMs}, CPU_MS_PER_INVOCATION in src/api/host-limits.ts is ${CPU_MS_PER_INVOCATION}`,
    );
  }
  const consumers = new Map(consumed.map((entry) => [queueFamilyOf(entry.queue), entry]));
  if (consumers.size !== consumed.length) {
    problems.push(`${scope}: a queue has more than one consumer`);
  }
  const deadLetter = consumers.get(DEAD_LETTER_SUFFIX)?.queue;
  if (deadLetter === undefined)
    problems.push(`${scope}: no consumer for a *-${DEAD_LETTER_SUFFIX} queue`);
  for (const family of Object.keys(MAX_RETRIES)) {
    checked.add(family);
    const consumer = consumers.get(family);
    if (consumer === undefined) {
      problems.push(`${scope}: no consumer for a *-${family} queue`);
      continue;
    }
    const { queue } = consumer;
    if (consumer.max_retries !== MAX_RETRIES[family]) {
      problems.push(
        `${scope}: ${queue} has max_retries ${consumer.max_retries}, MAX_RETRIES.${family} in src/queue/routing.ts is ${MAX_RETRIES[family]}`,
      );
    }
    const [list, settings] = jobs.queues.consumers.includes(consumer)
      ? ["JOBS_CONSUMER_SETTINGS", JOBS_CONSUMER_SETTINGS[family]]
      : ["CONSUMER_SETTINGS", CONSUMER_SETTINGS[family]];
    if (consumer.max_batch_size !== settings.maxBatchSize) {
      problems.push(
        `${scope}: ${queue} has max_batch_size ${consumer.max_batch_size}, ${list}.${family} in src/api/host-limits.ts is ${settings.maxBatchSize}`,
      );
    }
    if (consumer.max_batch_timeout !== settings.maxBatchTimeoutSeconds) {
      problems.push(
        `${scope}: ${queue} has max_batch_timeout ${consumer.max_batch_timeout}, ${list}.${family} in src/api/host-limits.ts is ${settings.maxBatchTimeoutSeconds}`,
      );
    }
    const concurrency = consumer.max_concurrency ?? "Auto";
    if (concurrency !== settings.maxConcurrency) {
      problems.push(
        `${scope}: ${queue} has max_concurrency ${concurrency}, ${list}.${family} in src/api/host-limits.ts is ${settings.maxConcurrency}`,
      );
    }
    if (consumer.dead_letter_queue !== deadLetter) {
      problems.push(
        `${scope}: ${queue} dead-letters to ${consumer.dead_letter_queue}, not ${deadLetter}`,
      );
    }
  }
  for (const [family, { queue }] of consumers) {
    if (!families.includes(family)) {
      problems.push(`${scope}: ${queue} has a consumer but no family in src/queue/routing.ts`);
    }
  }
}
for (const family of Object.keys(MAX_RETRIES)) {
  if (!checked.has(family)) problems.push(`MAX_RETRIES.${family} names no queue to check`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`check:retries: ${problem}`);
  process.exit(1);
}
console.log(
  `check:retries: ${scopes.length} scopes agree with MAX_RETRIES, CONSUMER_SETTINGS, CPU_MS_PER_INVOCATION, one shared dead-letter queue and the same ratelimits bindings`,
);
