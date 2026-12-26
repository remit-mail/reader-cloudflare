export const PROD = "prod";
export const DEV = "dev";

// mailJobs names the Worker that consumes the sync, body and mutation queues. The app
// Worker always consumes the smtp queue, so only one Worker ever sends. Dev holds test
// data only, so None: nothing consumes the four queues and nothing ticks.
//
// jobsQueues lists the queues, by family, that the jobs Worker consumes. A queue that is not on it
// stays with the app Worker. To go back, take the queue off the list. The calendar queue is on no
// list, because the jobs Worker is the only one that can run its jobs.
//
// codeUpdate is when a running tenant object takes new code. Dev resets at once, so the
// smoke test meets the new code. Prod lets a request finish first: a caller that loses the
// answer to a send may repeat it, and the mail goes out twice.
export const STAGES = {
  [DEV]: {
    mailJobs: "None",
    jobsQueues: ["fanout"],
    captureLoginMail: true,
    devMaintenance: true,
    codeUpdate: { mode: "immediate" },
  },
  [PROD]: {
    mailJobs: "SyncWorker",
    jobsQueues: ["fanout"],
    captureLoginMail: false,
    devMaintenance: false,
    codeUpdate: { mode: "deferred" },
  },
};

export const MAIL_JOBS = ["None", "AppWorker", "SyncWorker"];

export const SEND_FAMILY = "smtp";
export const MAIL_SERVER_FAMILIES = ["sync", "body", "mutation", SEND_FAMILY];
// What stands still while a release with another mail contract goes out.
export const PAUSED_FAMILIES = [...MAIL_SERVER_FAMILIES, "fanout", "dlq"];

export const parseStage = (value = PROD) => {
  if (Object.hasOwn(STAGES, value)) return value;
  console.error(`unknown stage ${value}; pick one of ${Object.keys(STAGES).join(", ")}`);
  process.exit(2);
};

export const stageSuffix = (stage) => (stage === PROD ? "" : `-${stage}`);
