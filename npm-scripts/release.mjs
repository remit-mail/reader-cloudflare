const READ_EVERY_MS = 2_000;
const EMPTY_READS = 5;
const READS_PER_PAUSE = 15;
const RUN_BETWEEN_PAUSES_MS = 10_000;
const PAUSES = 8;

class SendUnderWay extends Error {}

// Pauses the send queue at a moment when no send is under way. A Worker that resets during a
// send never sends that mail again, but can then only say that it may have arrived. A message stays in its queue until its job ends, so a paused queue that is empty has no send
// under way. Cloudflare calls the count approximate, hence several empty reads in a row. A
// message that only waits counts too, so the queue runs again between two pauses.
const pauseSends = async ({ sendQueue, pause, resume, queueState, wait }) => {
  for (let paused = 1; paused <= PAUSES; paused++) {
    await pause(sendQueue);
    let empty = 0;
    try {
      for (let read = 0; read < READS_PER_PAUSE && empty < EMPTY_READS; read++) {
        await wait(READ_EVERY_MS);
        empty = (await queueState(sendQueue)).backlog === 0 ? empty + 1 : 0;
      }
    } finally {
      if (empty < EMPTY_READS) await resume(sendQueue);
    }
    if (empty === EMPTY_READS) return;
    console.log(`deploy: a send is under way in ${sendQueue}, pause ${paused} of ${PAUSES}`);
    await wait(RUN_BETWEEN_PAUSES_MS);
  }
  throw new SendUnderWay(
    `deploy: NOT STARTED. ${sendQueue} still holds a send after about five minutes, and a reset now would leave that mail at "May have been sent". Both mail Workers still run the old release and the mail queues run. Cloudflare ends a delivery after 15 minutes and the queue gives up after its last try, so run npm run builds:retry later. When that fails too, npm run logs -- 60 shows what the send waits for.`,
  );
};

// Deploys both Workers in the order of issue #283. The mail queues stand still until the
// new release answers, so no job starts while the Workers differ. Every step can be
// repeated, so the next deploy finishes one that stopped.
export const releaseWorkers = async ({
  mailJobs,
  queues,
  sendQueue,
  app,
  sync,
  run,
  output,
  queueState,
  wait,
  awaitRelease,
  sameContract,
}) => {
  const mailWorker = { AppWorker: app.name, SyncWorker: sync.name }[mailJobs];
  // Only the app Worker sends, so the send queue never changes hands.
  const consumerOf = (queue) => (queue === sendQueue && mailWorker ? app.name : mailWorker);
  const others = queues.filter((queue) => queue !== sendQueue);
  const onQueues = (...args) => ["queues", ...args, "--config", app.config];
  const pause = (queue) => run(onQueues("pause-delivery", queue));
  const resume = (queue) => run(onQueues("resume-delivery", queue));
  const consumersOf = async (queue) =>
    JSON.parse(await output(onQueues("consumer", "worker", "list", queue, "--json")));

  const states = await Promise.all(queues.map(queueState));
  if (states.every(({ paused }) => !paused) && (await sameContract())) {
    // The sync Worker goes first: its jobs may meet an older app Worker, and never the reverse.
    await run(["deploy", "--config", sync.config]);
    await run(["deploy", "--config", app.config]);
    return;
  }

  try {
    // The others pause after the send queue and resume before it. So when both stand still, a
    // deploy stopped after its wait: no send runs, and the Workers can be on different releases.
    const stopped = (await queueState(sendQueue)).paused && (await queueState(others[0])).paused;
    if (!stopped && (await consumersOf(sendQueue)).length > 0) {
      await pauseSends({ sendQueue, pause, resume, queueState, wait });
    }
    for (const queue of [sendQueue, ...others]) await pause(queue);
    // `wrangler deploy` adds a consumer and never removes one, and a queue takes only one.
    for (const queue of queues) {
      for (const { service, script = service } of await consumersOf(queue)) {
        if (script !== consumerOf(queue))
          await run(onQueues("consumer", "worker", "remove", queue, script));
      }
    }
    await run(["deploy", "--config", app.config]);
    await run(["deploy", "--config", sync.config]);
    await awaitRelease();
    for (const queue of [...others, sendQueue]) await resume(queue);
  } catch (error) {
    if (error instanceof SendUnderWay) throw error;
    console.error(
      `deploy: STOPPED, AND MAIL MAY STAND STILL. These queues can still be paused: ${queues.join(", ")}. Mail waits in them until a deploy finishes, and a queue drops what it holds longer than its retention period. Merge a fix or run npm run builds:retry. Do not revert to a release whose deploy has no release.mjs: it would leave them paused and still turn green.`,
    );
    throw error;
  }
};
