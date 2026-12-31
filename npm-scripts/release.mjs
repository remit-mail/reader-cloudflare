const READ_EVERY_MS = 2_000;
const EMPTY_READS = 5;
const READS_PER_PAUSE = 15;
const RUN_BETWEEN_PAUSES_MS = 10_000;
const PAUSES = 8;

// The deploy ended before it touched the app, sync or jobs Worker, and the queues run.
class NotReleased extends Error {}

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
  throw new NotReleased(
    `deploy: NOT STARTED. ${sendQueue} still holds a send after about five minutes, and a reset now would leave that mail at "May have been sent". Every Worker still runs the old release and the queues run. Cloudflare ends a delivery after 15 minutes and the queue gives up after its last try, so run npm run builds:retry later. When that fails too, npm run logs -- 60 shows what the send waits for.`,
  );
};

// Deploys the three Workers. A release that keeps the mail contract pauses nothing. For any other,
// the queues stand still until the new release answers, so no job starts while the Workers differ.
//
// The app Worker goes last, always. A new job may meet an older tenant object, and never the
// reverse. And its deploy starts the mail migrations: a mail job of the old release that is still at
// work then could erase a mail that the new one gives back. The sync Worker's deploy ends it first.
//
// `migrate` changes the app database. The old release can fail on what it writes, and a job has only
// a few tries, so with another contract it waits until the queues stand still. When it fails, the
// queues run again, unless a deploy before this one stopped halfway.
//
// Every step can be repeated, so the next deploy finishes one that stopped.
//
// `queues` are the queues that can stand still, and `consumes` of a Worker is what its config takes.
export const releaseWorkers = async ({
  queues,
  sendQueue,
  app,
  sync,
  jobs,
  run,
  output,
  queueState,
  wait,
  migrate,
  awaitRelease,
  sameContract,
}) => {
  const workers = [sync, jobs, app];
  const consumerOf = (queue) => workers.find(({ consumes }) => consumes.includes(queue))?.name;
  const others = queues.filter((queue) => queue !== sendQueue);
  const onQueues = (...args) => ["queues", ...args, "--config", app.config];
  const pause = (queue) => run(onQueues("pause-delivery", queue));
  const resume = (queue) => run(onQueues("resume-delivery", queue));
  const resumeAll = async () => {
    for (const queue of [...others, sendQueue]) await resume(queue);
  };
  const migrateFirst = async () => {
    try {
      await migrate();
    } catch (cause) {
      throw new NotReleased(
        "deploy: STOPPED AT THE APP DATABASE. The app, sync and jobs Workers are as they were, and the queues run. The login Worker is already on this release. A migration that Cloudflare refused changed nothing. Those before it in the log above stay, and the Workers now run on them. Merge a fix or run npm run builds:retry.",
        { cause },
      );
    }
  };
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
    await migrateFirst();
    // A queue that no Worker of this release takes: the one that had it would go on with it.
    for (const queue of queues) {
      if (consumerOf(queue) === undefined) await freeFromOthers(queue);
    }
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
    if (!stopped && (await consumersOf(sendQueue)).length > 0) {
      await pauseSends({ sendQueue, pause, resume, queueState, wait });
    }
    for (const queue of [sendQueue, ...others]) await pause(queue);
    // Before a queue loses its consumer, so that the queues can run again when this fails.
    if (stopped) await migrate();
    else
      await migrateFirst().catch(async (error) => {
        await resumeAll();
        throw error;
      });
    for (const queue of queues) await freeFromOthers(queue);
    for (const worker of workers) await deploy(worker);
    await awaitRelease();
    await resumeAll();
  } catch (error) {
    if (error instanceof NotReleased) throw error;
    console.error(
      `deploy: STOPPED, AND MAIL MAY STAND STILL. These queues can still be paused: ${queues.join(", ")}. Mail waits in them until a deploy finishes, and a queue drops what it holds longer than its retention period. Merge a fix or run npm run builds:retry. Do not revert to a release whose deploy has no release.mjs, or one that knows fewer queues: it would leave them paused and still turn green.`,
    );
    throw error;
  }
};
