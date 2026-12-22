// Deploys both Workers in the order of issue #283. The mail queues stand still until the
// new release answers, so no job starts while the Workers differ. Every step can be
// repeated, so the next deploy finishes one that stopped.
export const releaseWorkers = ({ mailJobs, queues, app, sync, run, output, awaitRelease }) => {
  const consumer = { AppWorker: app.name, SyncWorker: sync.name }[mailJobs];
  const onQueues = (...args) => ["queues", ...args, "--config", app.config];
  try {
    for (const queue of queues) run(onQueues("pause-delivery", queue));
    // `wrangler deploy` adds a consumer and never removes one, and a queue takes only one.
    for (const queue of queues) {
      const consumers = output(onQueues("consumer", "worker", "list", queue, "--json"));
      for (const { script } of JSON.parse(consumers)) {
        if (script !== consumer) run(onQueues("consumer", "worker", "remove", queue, script));
      }
    }
    run(["deploy", "--config", app.config]);
    run(["deploy", "--config", sync.config]);
    awaitRelease();
    for (const queue of queues) run(onQueues("resume-delivery", queue));
  } catch (error) {
    console.error(
      `deploy: STOPPED, AND MAIL MAY STAND STILL. These queues can still be paused: ${queues.join(", ")}. Mail waits in them until a deploy finishes, and a queue drops what it holds longer than its retention period. Merge a fix or run npm run builds:retry. Do not revert to a release whose deploy has no release.mjs: it would leave them paused and still turn green.`,
    );
    throw error;
  }
};
