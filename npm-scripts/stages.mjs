export const PROD = "prod";
export const DEV = "dev";

// mailJobs names the Worker that consumes the four queues that reach a mail server.
// Dev holds test data only, so None: nothing consumes them and nothing ticks.
// codeUpdate is when a running Durable Object takes new code. Dev resets at once,
// so the smoke test meets the new code; prod lets mail work in flight finish first.
export const STAGES = {
  [DEV]: { mailJobs: "None", captureLoginMail: true, codeUpdate: { mode: "immediate" } },
  [PROD]: { mailJobs: "SyncWorker", captureLoginMail: false, codeUpdate: { mode: "deferred" } },
};

export const MAIL_JOBS = ["None", "AppWorker", "SyncWorker"];

export const MAIL_SERVER_FAMILIES = ["sync", "body", "mutation", "smtp"];

export const parseStage = (value = PROD) => {
  if (Object.hasOwn(STAGES, value)) return value;
  console.error(`unknown stage ${value}; pick one of ${Object.keys(STAGES).join(", ")}`);
  process.exit(2);
};

export const stageSuffix = (stage) => (stage === PROD ? "" : `-${stage}`);
