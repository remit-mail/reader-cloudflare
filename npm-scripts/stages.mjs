export const PROD = "prod";
export const DEV = "dev";

// mailJobs says whether the stage works on real mailboxes. With SyncWorker the sync Worker
// consumes the sync, body and mutation queues. Dev holds test data only, so None: nothing consumes
// those three and nothing ticks.
//
// jobsQueues lists the queues, by the end of their name, that the jobs Worker consumes. A queue that
// is not on it stays with the app Worker. To go back, take the queue off the list. The calendar
// queue is on no list, because the jobs Worker is the only one that can run its jobs. smtp, the
// queue of the sends, is on the list of dev only. On None no other Worker takes it.
//
// refusingMailServer gives the jobs Worker a mail server in its own memory, which refuses every mail.
// So dev sends the whole way and never reaches a real one.
//
// codeUpdate is when a running tenant object takes new code. Dev resets at once, so the
// smoke test meets the new code. Prod lets a request finish first: a caller that loses the
// answer to a send may repeat it, and the mail goes out twice.
export const STAGES = {
  [DEV]: {
    mailJobs: "None",
    jobsQueues: ["smtp", "fanout", "dlq"],
    refusingMailServer: true,
    captureLoginMail: true,
    devMaintenance: true,
    codeUpdate: { mode: "immediate" },
  },
  [PROD]: {
    mailJobs: "SyncWorker",
    jobsQueues: ["fanout", "dlq"],
    refusingMailServer: false,
    captureLoginMail: false,
    devMaintenance: false,
    codeUpdate: { mode: "deferred" },
  },
};

export const MAIL_JOBS = ["None", "SyncWorker"];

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
