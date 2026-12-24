export const PROD = "prod";
export const DEV = "dev";

// mailJobs names the Worker that consumes the sync, body and mutation queues. The app
// Worker always consumes the smtp queue, so only one Worker ever sends. Dev holds test
// data only, so None: nothing consumes the four queues and nothing ticks.
export const STAGES = {
  [DEV]: { mailJobs: "None", captureLoginMail: true, devMaintenance: true },
  [PROD]: { mailJobs: "SyncWorker", captureLoginMail: false, devMaintenance: false },
};

export const MAIL_JOBS = ["None", "AppWorker", "SyncWorker"];

export const SEND_FAMILY = "smtp";
export const MAIL_SERVER_FAMILIES = ["sync", "body", "mutation", SEND_FAMILY];

export const parseStage = (value = PROD) => {
  if (Object.hasOwn(STAGES, value)) return value;
  console.error(`unknown stage ${value}; pick one of ${Object.keys(STAGES).join(", ")}`);
  process.exit(2);
};

export const stageSuffix = (stage) => (stage === PROD ? "" : `-${stage}`);
