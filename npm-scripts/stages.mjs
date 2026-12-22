export const PROD = "prod";
export const DEV = "dev";

// mailJobs names the Worker that consumes the four queues that reach a mail server.
// Dev holds test data only, so None: nothing consumes them and nothing ticks.
export const STAGES = {
  [DEV]: { mailJobs: "None", captureLoginMail: true },
  [PROD]: { mailJobs: "SyncWorker", captureLoginMail: false },
};

export const MAIL_JOBS = ["None", "AppWorker", "SyncWorker"];

export const MAIL_SERVER_FAMILIES = ["sync", "body", "mutation", "smtp"];

export const parseStage = (value = PROD) => {
  if (Object.hasOwn(STAGES, value)) return value;
  console.error(`unknown stage ${value}; pick one of ${Object.keys(STAGES).join(", ")}`);
  process.exit(2);
};

export const stageSuffix = (stage) => (stage === PROD ? "" : `-${stage}`);
