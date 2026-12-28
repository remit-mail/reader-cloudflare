const READ_EVERY_MS = 2_000;
const EMPTY_READS = 5;
const READS_PER_PAUSE = 15;
const RUN_BETWEEN_PAUSES_MS = 10_000;
const PAUSES = 8;

class StillHoldsJobs extends Error {}

// Pauses a queue at a moment when it holds no job. A message stays in its queue until its job ends,
// so a paused queue that is empty has none under way either. Cloudflare calls the count
// approximate, hence several empty reads in a row. A message that only waits counts too, so the
// queue runs again between two pauses.
const pauseWhenEmpty = async (queue, { pause, resume, queueState, wait }) => {
  for (let paused = 1; paused <= PAUSES; paused++) {
    await pause(queue);
    let empty = 0;
    try {
      for (let read = 0; read < READS_PER_PAUSE && empty < EMPTY_READS; read++) {
        await wait(READ_EVERY_MS);
        empty = (await queueState(queue)).backlog === 0 ? empty + 1 : 0;
      }
    } finally {
      if (empty < EMPTY_READS) await resume(queue);
    }
    if (empty === EMPTY_READS) return;
    console.log(`deploy: ${queue} still holds a job, pause ${paused} of ${PAUSES}`);
    await wait(RUN_BETWEEN_PAUSES_MS);
  }
  throw new StillHoldsJobs(
    `deploy: NOT STARTED. ${queue} still holds a job after about five minutes. A reset now would leave a mail that goes out at "May have been sent", and the new release may not know the job of a move or an erase. Every Worker still runs the old release and the queues run. Run npm run builds:retry later. When that fails too, npm run logs -- 60 shows what the job waits for.`,
  );
};

// Deploys the three Workers. A release that keeps the mail contract pauses nothing. For any other,
// the queues stand still until the new release answers, so no job starts while the Workers differ.
// Every step can be repeated, so the next deploy finishes one that stopped.
//
// Some queues first run empty. A Worker that resets during a send never sends that mail again, but
// can then only say that it may have arrived. And a release can change the kinds of the jobs that
// move and erase mail: the other release drops them, and the person has to do it again. So the
// `changeQueues` run empty too, first the queue of the bulk jobs, which fill the other.
//
// `queues` are the queues that can stand still, and `consumes` of a Worker is what its config takes.
export const releaseWorkers = async ({
  queues,
  sendQueue,
  changeQueues,
  app,
  sync,
  jobs,
  run,
  output,
  queueState,
  wait,
  awaitRelease,
  sameContract,
}) => {
  const workers = [sync, jobs, app];
  const consumerOf = (queue) => workers.find(({ consumes }) => consumes.includes(queue))?.name;
  const others = queues.filter((queue) => queue !== sendQueue);
  const onQueues = (...args) => ["queues", ...args, "--config", app.config];
  const pause = (queue) => run(onQueues("pause-delivery", queue));
  const resume = (queue) => run(onQueues("resume-delivery", queue));
  const deploy = ({ config }) => run(["deploy", "--config", config]);
  const consumersOf = async (queue) =>
    JSON.parse(await output(onQueues("consumer", "worker", "list", queue, "--json"))).map(
      ({ service, script = service }) => script,
    );
  // `wrangler deploy` adds a consumer and never removes one, and a queue takes only one.
  const freeFromOthers = async (queue) => {
    for (const script of await consumersOf(queue)) {
      if (script !== consumerOf(queue))
        await run(onQueues("consumer", "worker", "remove", queue, script));
    }
  };

  const states = await Promise.all(queues.map(queueState));
  if (states.every(({ paused }) => !paused) && (await sameContract())) {
    // A queue that no Worker of this release takes keeps its messages.
    for (const queue of queues) if (consumerOf(queue) === undefined) await freeFromOthers(queue);
    // The app Worker goes last: a new job may meet an older tenant object, and never the reverse.
    // A queue that changes Workers has no consumer from right before the deploy of its new one.
    for (const worker of workers) {
      try {
        for (const queue of worker.consumes) await freeFromOthers(queue);
        await deploy(worker);
      } catch (error) {
        console.error(
          `deploy: STOPPED at ${worker.name}. No queue is paused. A queue that moves to this Worker can be without a consumer, and its jobs then wait until a deploy finishes: ${worker.consumes.join(", ") || "none"}. Merge a fix or run npm run builds:retry.`,
        );
        throw error;
      }
    }
    return;
  }

  try {
    // The others pause after the send queue and resume before it. So when both stand still, a
    // deploy stopped after its wait: no send runs, and the Workers can be on different releases.
    const stopped = (await queueState(sendQueue)).paused && (await queueState(others[0])).paused;
    for (const queue of stopped ? [] : [sendQueue, ...changeQueues]) {
      if ((await consumersOf(queue)).length > 0) {
        await pauseWhenEmpty(queue, { pause, resume, queueState, wait });
      }
    }
    for (const queue of [sendQueue, ...others]) await pause(queue);
    for (const queue of queues) await freeFromOthers(queue);
    for (const worker of [app, sync, jobs]) await deploy(worker);
    await awaitRelease();
    for (const queue of [...others, sendQueue]) await resume(queue);
  } catch (error) {
    if (error instanceof StillHoldsJobs) {
      for (const queue of [...changeQueues, sendQueue]) await resume(queue);
      throw error;
    }
    console.error(
      `deploy: STOPPED, AND MAIL MAY STAND STILL. These queues can still be paused: ${queues.join(", ")}. Mail waits in them until a deploy finishes, and a queue drops what it holds longer than its retention period. Merge a fix or run npm run builds:retry. Do not revert to a release whose deploy has no release.mjs, or one that knows fewer queues: it would leave them paused and still turn green.`,
    );
    throw error;
  }
};
