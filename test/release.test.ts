import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseWorkers } from "../npm-scripts/release.mjs";
import { DEV, PAUSED_FAMILIES, PROD, STAGES } from "../npm-scripts/stages.mjs";
import {
  JOBS_WRANGLER_CONFIG,
  readJsonc,
  renderJobsWrangler,
  renderSyncWrangler,
  renderWrangler,
  SYNC_WRANGLER_CONFIG,
  WRANGLER_CONFIG,
} from "../npm-scripts/wrangler-config.mjs";

type MailJobs = "None" | "AppWorker" | "SyncWorker";

const outputs = {
  worker_name: "app",
  queues: Object.fromEntries(
    [...PAUSED_FAMILIES, "calendar"].map((family) => [family, `app-${family}`]),
  ),
};
const queues: string[] = PAUSED_FAMILIES.map((family: string) => `app-${family}`);
const sendQueue = "app-smtp";
const others = queues.filter((queue) => queue !== sendQueue);
const mailJobQueues = ["app-sync", "app-body", "app-mutation"];
const fanout = "app-fanout";
// Whoever has the mail jobs and the fanout jobs, the app Worker has the other two queues.
const heldBy = (mailJobs: string, fanoutJobs = "app") => ({
  ...Object.fromEntries(mailJobQueues.map((queue) => [queue, mailJobs])),
  [sendQueue]: "app",
  [fanout]: fanoutJobs,
  "app-dlq": "app",
});

// Stands in for wrangler and the account behind it: a queue takes one consumer, and a
// deploy adds the consumers of its config and removes none.
const account = (consumers: Record<string, string> = {}) => {
  const paused = new Set<string>();
  const log: string[] = [];
  let underWay = 0;
  let waiting = 0;
  let endsIn = 0;
  let stopAt = Number.POSITIVE_INFINITY;
  let sameContract = false;
  const step = (name: string) => {
    if (log.length === stopAt) throw new Error(`stopped at ${name}`);
    log.push(name);
  };

  // A send under way ends on its own time, paused or not. One that waits starts and ends
  // only while its queue runs.
  const pass = (ms: number) => {
    endsIn -= ms;
    if (endsIn <= 0) underWay = 0;
    if (!paused.has(sendQueue)) waiting = 0;
  };

  const release = async (mailJobs: MailJobs, jobsQueues: string[] = []) => {
    const settings = { ...STAGES.prod, mailJobs, jobsQueues };
    const config = { operator_emails: [] };
    const rendered = {
      "app.jsonc": renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, "prod", settings),
      "sync.jsonc": renderSyncWrangler(
        readJsonc(SYNC_WRANGLER_CONFIG),
        outputs,
        config,
        "prod",
        settings,
      ),
      "jobs.jsonc": renderJobsWrangler(
        readJsonc(JOBS_WRANGLER_CONFIG),
        outputs,
        config,
        "prod",
        settings,
      ),
    };
    const worker = (config: keyof typeof rendered) => ({
      name: rendered[config].name,
      config,
      consumes: rendered[config].queues.consumers.map(({ queue }: { queue: string }) => queue),
    });
    log.length = 0;
    await releaseWorkers({
      queues,
      sendQueue,
      app: worker("app.jsonc"),
      sync: worker("sync.jsonc"),
      jobs: worker("jobs.jsonc"),
      run: (args: string[]) => {
        const command = args.slice(0, -2);
        const path = args.at(-1) as keyof typeof rendered;
        step([...command, ...(command[0] === "deploy" ? [path] : [])].join(" "));
        if (command[0] === "deploy") {
          if (!sameContract) assert.equal(underWay, 0, "a Worker resets during a send");
          const { name, queues } = rendered[path];
          for (const { queue } of queues.consumers) {
            assert.ok([undefined, name].includes(consumers[queue]), `${queue} has a consumer`);
            consumers[queue] = name;
          }
          return;
        }
        const queue = command.find((arg) => queues.includes(arg)) ?? "";
        if (command[1] === "pause-delivery") paused.add(queue);
        else if (command[1] === "resume-delivery") paused.delete(queue);
        else {
          assert.equal(consumers[queue], command.at(-1));
          delete consumers[queue];
        }
      },
      output: (args: string[]) => {
        const queue = args[4] ?? "";
        const script = consumers[queue];
        if (script === undefined) return "[]";
        // Wrangler takes both names for the Worker of a consumer, so the list can hold either.
        return JSON.stringify([script === "app" ? { service: script } : { script }]);
      },
      queueState: async (queue: string) => ({
        paused: paused.has(queue),
        backlog: queue === sendQueue ? underWay + waiting : 0,
      }),
      wait: async (ms: number) => pass(ms),
      awaitRelease: () => step("await the release"),
      sameContract: async () => sameContract,
    });
  };

  return {
    log,
    release,
    send: (ms: number) => {
      underWay = 1;
      endsIn = ms;
    },
    queueOne: () => {
      waiting = 1;
    },
    keepContract: () => {
      sameContract = true;
    },
    stop: (at: number) => {
      stopAt = at;
    },
    state: () => ({
      paused: [...paused],
      consumers: Object.fromEntries(
        queues.filter((queue) => consumers[queue]).map((queue) => [queue, consumers[queue]]),
      ),
    }),
  };
};

const moves: { from: string; to: MailJobs; consumer: string }[] = [
  { from: "app", to: "SyncWorker", consumer: "app-sync" },
  { from: "app-sync", to: "AppWorker", consumer: "app" },
];

for (const { from, to, consumer } of moves) {
  test(`to ${to}: pauses, hands over the mail job queues, deploys, waits, resumes`, async () => {
    const cloudflare = account(heldBy(from));
    await cloudflare.release(to);
    assert.deepEqual(cloudflare.log, [
      `queues pause-delivery ${sendQueue}`,
      ...[sendQueue, ...others].map((queue) => `queues pause-delivery ${queue}`),
      ...mailJobQueues.map((queue) => `queues consumer worker remove ${queue} ${from}`),
      "deploy app.jsonc",
      "deploy sync.jsonc",
      "deploy jobs.jsonc",
      "await the release",
      ...[...others, sendQueue].map((queue) => `queues resume-delivery ${queue}`),
    ]);
    assert.deepEqual(cloudflare.state(), { paused: [], consumers: heldBy(consumer) });
  });

  test(`to ${to}: a send under way ends before a Worker resets`, async (t) => {
    t.mock.method(console, "log", () => undefined);
    const cloudflare = account(heldBy(from));
    cloudflare.send(100_000);
    cloudflare.queueOne();
    await cloudflare.release(to);
    assert.deepEqual(cloudflare.state(), { paused: [], consumers: heldBy(consumer) });
  });

  test(`to ${to}: a send that hangs stops the deploy before it changes anything`, async (t) => {
    t.mock.method(console, "log", () => undefined);
    const said = t.mock.method(console, "error", () => undefined);
    const cloudflare = account(heldBy(from));
    cloudflare.send(Number.POSITIVE_INFINITY);
    await assert.rejects(() => cloudflare.release(to), /NOT STARTED. app-smtp still holds a send/);
    assert.equal(said.mock.callCount(), 0);
    assert.deepEqual(
      [...new Set(cloudflare.log)],
      [`queues pause-delivery ${sendQueue}`, `queues resume-delivery ${sendQueue}`],
    );
    assert.deepEqual(cloudflare.state(), { paused: [], consumers: heldBy(from) });
  });

  test(`to ${to}: a second deploy finishes one that stopped at any step`, async (t) => {
    const said = t.mock.method(console, "error", () => undefined);
    const whole = account(heldBy(from));
    await whole.release(to);
    for (let at = 0; at < whole.log.length; at++) {
      const cloudflare = account(heldBy(from));
      cloudflare.stop(at);
      await assert.rejects(() => cloudflare.release(to), /^Error: stopped at/);
      assert.match(String(said.mock.calls.at(-1)?.arguments[0]), /app-sync, app-body/);
      cloudflare.stop(Number.POSITIVE_INFINITY);
      // The queue took a mail while it stood still. The Workers can be on two releases
      // now, so it must wait for the end of the next deploy.
      const mixed = cloudflare.state().paused.length === queues.length;
      if (mixed) cloudflare.queueOne();
      await cloudflare.release(to);
      assert.deepEqual(cloudflare.state(), { paused: [], consumers: heldBy(consumer) }, `at ${at}`);
      const { log } = cloudflare;
      const resumed = log.indexOf(`queues resume-delivery ${sendQueue}`);
      if (mixed) assert.ok(resumed > log.indexOf("await the release"), `at ${at}`);
    }
  });
}

test("a consumer of the Worker that mailJobs names stays", async () => {
  const cloudflare = account(heldBy("app-sync"));
  await cloudflare.release("SyncWorker");
  assert.deepEqual(
    cloudflare.log.filter((command) => command.includes("remove")),
    [],
  );
});

test("None leaves no consumer on the mail queues", async () => {
  const cloudflare = account(heldBy("app"));
  await cloudflare.release("None");
  assert.deepEqual(cloudflare.state(), {
    paused: [],
    consumers: { [fanout]: "app", "app-dlq": "app" },
  });
});

test("the same contract pauses nothing, also while a send is under way", async () => {
  const cloudflare = account(heldBy("app-sync"));
  cloudflare.keepContract();
  cloudflare.send(Number.POSITIVE_INFINITY);
  await cloudflare.release("SyncWorker");
  assert.deepEqual(cloudflare.log, ["deploy sync.jsonc", "deploy jobs.jsonc", "deploy app.jsonc"]);
});

test("the same contract: a stop leaves the queues running, and the next release finishes", async () => {
  for (const at of [0, 1, 2]) {
    const cloudflare = account(heldBy("app-sync"));
    cloudflare.keepContract();
    cloudflare.stop(at);
    await assert.rejects(() => cloudflare.release("SyncWorker"), /^Error: stopped at/);
    assert.deepEqual(cloudflare.state().paused, [], `at ${at}`);
    cloudflare.stop(Number.POSITIVE_INFINITY);
    await cloudflare.release("SyncWorker");
    assert.deepEqual(
      cloudflare.log,
      ["deploy sync.jsonc", "deploy jobs.jsonc", "deploy app.jsonc"],
      `at ${at}`,
    );
  }
});

test("the jobs Worker takes the calendar queue on every stage, whatever its list says", () => {
  for (const stage of [DEV, PROD]) {
    const { queues } = renderJobsWrangler(
      readJsonc(JOBS_WRANGLER_CONFIG),
      outputs,
      { operator_emails: [] },
      stage,
    );
    const consumed = queues.consumers.map(({ queue }: { queue: string }) => queue);
    assert.ok(consumed.includes("app-calendar"), stage);
  }
});

const fanoutMoves = [
  {
    to: "the jobs Worker",
    from: "app",
    consumer: "app-jobs",
    jobsQueues: ["fanout"],
    order: [
      "deploy sync.jsonc",
      `queues consumer worker remove ${fanout} app`,
      "deploy jobs.jsonc",
      "deploy app.jsonc",
    ],
  },
  {
    to: "the app Worker",
    from: "app-jobs",
    consumer: "app",
    jobsQueues: [],
    order: [
      "deploy sync.jsonc",
      "deploy jobs.jsonc",
      `queues consumer worker remove ${fanout} app-jobs`,
      "deploy app.jsonc",
    ],
  },
];

for (const { to, from, consumer, jobsQueues, order } of fanoutMoves) {
  test(`the fanout queue moves to ${to}, and no other queue stops at any step`, async (t) => {
    t.mock.method(console, "error", () => undefined);
    for (let at = 0; at <= order.length; at++) {
      const cloudflare = account(heldBy("app-sync", from));
      cloudflare.keepContract();
      if (at < order.length) {
        cloudflare.stop(at);
        await assert.rejects(() => cloudflare.release("SyncWorker", jobsQueues), /stopped at/);
        const { paused, consumers } = cloudflare.state();
        assert.deepEqual(paused, [], `at ${at}`);
        const { [fanout]: _moving, ...running } = heldBy("app-sync");
        const { [fanout]: _moved, ...left } = consumers;
        assert.deepEqual(left, running, `at ${at}`);
        cloudflare.stop(Number.POSITIVE_INFINITY);
      }
      await cloudflare.release("SyncWorker", jobsQueues);
      if (at === order.length) assert.deepEqual(cloudflare.log, order);
      assert.deepEqual(cloudflare.state(), {
        paused: [],
        consumers: heldBy("app-sync", consumer),
      });
    }
  });
}

test("a queue that stands still takes the long way, whatever the contract is", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const cloudflare = account(heldBy("app-sync"));
  cloudflare.stop(1);
  await assert.rejects(() => cloudflare.release("SyncWorker"), /^Error: stopped at/);
  assert.deepEqual(cloudflare.state().paused, [sendQueue]);
  cloudflare.stop(Number.POSITIVE_INFINITY);
  cloudflare.keepContract();
  await cloudflare.release("SyncWorker");
  assert.ok(cloudflare.log.includes("await the release"));
  assert.deepEqual(cloudflare.state().paused, []);
});
