import { CF_ENV, MAIL_WORKERS, PROJECT, readEnvFile } from "./env.mjs";

const PREFIX = `${PROJECT}: `;

const env = readEnvFile(CF_ENV);
const token = env.CLOUDFLARE_API_TOKEN;
const account = env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) {
  console.error(`${CF_ENV} does not set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID`);
  process.exit(1);
}

const eq = (key, value) => ({ key, operation: "eq", type: "string", value });
// `in` takes its values as one comma-separated string.
const fromMailWorkers = {
  key: "$metadata.service",
  operation: "in",
  type: "string",
  value: MAIL_WORKERS.join(","),
};
const count = { operator: "count", alias: "count" };
const of = (operator, key) => ({ operator, key, keyType: "number", alias: `${operator}_${key}` });

const queries = [
  {
    name: "requests by status class",
    description: "Every HTTP response over time, split into 2xx, 3xx, 4xx and 5xx.",
    filters: [eq("event", "http.response")],
    calculations: [count],
    groupBys: ["statusClass"],
  },
  {
    name: "4xx and 5xx by route",
    description: "The 20 routes with the most error responses.",
    filters: [
      eq("event", "http.response"),
      { key: "status", operation: "gte", type: "number", value: 400 },
    ],
    calculations: [count],
    groupBys: ["route", "statusClass"],
    orderBy: "count",
    limit: 20,
  },
  {
    name: "latency by route",
    description: "median and p95 of durationMs per route.",
    filters: [eq("event", "http.response")],
    calculations: [of("median", "durationMs"), of("p95", "durationMs"), count],
    groupBys: ["route"],
    orderBy: "p95_durationMs",
    limit: 20,
  },
  {
    name: "messages synced per account",
    description: "Envelopes reader's message sync stored per account, from each batch.",
    filters: [eq("message", "Message sync batch complete")],
    calculations: [of("sum", "syncedCount"), count],
    groupBys: ["accountId"],
    orderBy: "sum_syncedCount",
  },
  {
    name: "bodies synced per account",
    description: "Bodies reader's body sync stored, skipped and failed per account.",
    filters: [eq("message", "Body sync complete")],
    calculations: [of("sum", "synced"), of("sum", "skipped"), of("sum", "failed")],
    groupBys: ["accountId"],
    orderBy: "sum_synced",
  },
  {
    name: "sync failures per tenant",
    description: "Failed sync queue deliveries per tenant, event type and error kind.",
    filters: [eq("event", "queue.consume"), eq("family", "sync"), eq("outcome", "Retried")],
    calculations: [count],
    groupBys: ["tenantId", "type", "errorKind"],
    orderBy: "count",
  },
  {
    name: "body sync failures per tenant",
    description: "Failed body queue deliveries per tenant and error kind.",
    filters: [eq("event", "queue.consume"), eq("family", "body"), eq("outcome", "Retried")],
    calculations: [count],
    groupBys: ["tenantId", "type", "errorKind"],
    orderBy: "count",
  },
  {
    name: "imap failures",
    description: "IMAP failures reader's workers report, by operation and failure kind.",
    filters: [eq("event", "imap.failure")],
    calculations: [of("sum", "count")],
    groupBys: ["operation", "failureKind"],
    orderBy: "sum_count",
  },
  {
    name: "queue consumes by family",
    description:
      "Queue deliveries per Worker, family, event type and outcome, with p95 durationMs, poolWaitMs and slowestMailCallMs, and the median of medianMailCallMs.",
    filters: [eq("event", "queue.consume")],
    calculations: [
      count,
      of("p95", "durationMs"),
      of("p95", "poolWaitMs"),
      of("p95", "slowestMailCallMs"),
      of("median", "medianMailCallMs"),
    ],
    groupBys: ["$metadata.service", "place", "family", "type", "outcome"],
    orderBy: "count",
  },
  {
    name: "queue dead letters",
    description: "Messages the shared dead-letter queue received, by family and event type.",
    filters: [eq("event", "queue.dlq")],
    calculations: [count],
    groupBys: ["family", "type"],
    orderBy: "count",
  },
  {
    name: "scheduler ticks per tenant",
    description:
      "Cron scheduler ticks per Worker, tenant and outcome: accounts scanned, syncs enqueued, moves and erases that got lost and were undone.",
    filters: [eq("event", "scheduler.tick")],
    calculations: [
      count,
      of("sum", "scanned"),
      of("sum", "enqueued"),
      of("sum", "undone"),
      of("sum", "lostChangesFailed"),
      of("sum", "sweepFailed"),
      of("p95", "durationMs"),
    ],
    groupBys: ["tickedBy", "tenantId", "outcome"],
    orderBy: "count",
  },
  {
    name: "errors by kind",
    description: "Every line with an errorKind, by kind and event.",
    filters: [{ key: "errorKind", operation: "exists", type: "string" }],
    calculations: [count],
    groupBys: ["errorKind", "event"],
    orderBy: "count",
  },
];

const api = async (method, path, body) => {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/${path}`,
    {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  const payload = await response.json();
  if (!response.ok || !payload.success) {
    console.error(
      `${method} ${path} failed: ${response.status} ${JSON.stringify(payload.errors ?? payload)}`,
    );
    process.exit(1);
  }
  return payload.result;
};

const toBody = (query) => ({
  name: `${PREFIX}${query.name}`,
  description: query.description,
  adhoc: false,
  parameters: {
    datasets: ["cloudflare-workers"],
    filterCombination: "and",
    filters: [fromMailWorkers, ...query.filters],
    calculations: query.calculations,
    groupBys: query.groupBys.map((value) => ({ type: "string", value })),
    ...(query.orderBy === undefined ? {} : { orderBy: { value: query.orderBy, order: "desc" } }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
  },
});

const existing = await api("GET", "queries?perPage=50");
const byName = new Map(existing.map((saved) => [saved.name, saved]));
for (const query of queries) {
  const body = toBody(query);
  const saved = byName.get(body.name);
  const result =
    saved === undefined
      ? await api("POST", "queries", body)
      : await api("PATCH", `queries/${saved.id}`, body);
  console.log(`${saved === undefined ? "created" : "updated"} ${result.id} ${body.name}`);
}
console.log(`https://dash.cloudflare.com/${account}/workers-and-pages/observability`);
