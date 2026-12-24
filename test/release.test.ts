import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseWorkers } from "../npm-scripts/release.mjs";
import { MAIL_SERVER_FAMILIES, STAGES } from "../npm-scripts/stages.mjs";
import {
  readJsonc,
  renderSyncWrangler,
  renderWrangler,
  SYNC_WRANGLER_CONFIG,
  WRANGLER_CONFIG,
} from "../npm-scripts/wrangler-config.mjs";

type MailJobs = "None" | "AppWorker" | "SyncWorker";

const families: string[] = [...MAIL_SERVER_FAMILIES, "fanout", "dlq"];
const outputs = {
  worker_name: "app",
  queues: Object.fromEntries(families.map((family) => [family, `app-${family}`])),
};
const mail: string[] = MAIL_SERVER_FAMILIES.map((family: string) => `app-${family}`);
const sendQueue = "app-smtp";
const others = mail.filter((queue) => queue !== sendQueue);
// Whoever has the other three, the app Worker has the send queue.
const heldBy = (worker: string) => ({
  ...Object.fromEntries(others.map((queue) => [queue, worker])),
  [sendQueue]: "app",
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

  const release = async (mailJobs: MailJobs) => {
    const settings = { ...STAGES.prod, mailJobs };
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
    };
    log.length = 0;
    await releaseWorkers({
      mailJobs,
      queues: mail,
      sendQueue,
      app: { name: rendered["app.jsonc"].name, config: "app.jsonc" },
      sync: { name: rendered["sync.jsonc"].name, config: "sync.jsonc" },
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
        const queue = command.find((arg) => mail.includes(arg)) ?? "";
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
        mail.filter((queue) => consumers[queue]).map((queue) => [queue, consumers[queue]]),
      ),
    }),
  };
};

const moves: { from: string; to: MailJobs; consumer: string }[] = [
  { from: "app", to: "SyncWorker", consumer: "app-sync" },
  { from: "app-sync", to: "AppWorker", consumer: "app" },
];

for (const { from, to, consumer } of moves) {
  test(`to ${to}: pauses, hands over the other three queues, deploys, waits, resumes`, async () => {
    const cloudflare = account(heldBy(from));
    await cloudflare.release(to);
    assert.deepEqual(cloudflare.log, [
      `queues pause-delivery ${sendQueue}`,
      ...[sendQueue, ...others].map((queue) => `queues pause-delivery ${queue}`),
      ...others.map((queue) => `queues consumer worker remove ${queue} ${from}`),
      "deploy app.jsonc",
      "deploy sync.jsonc",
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
    const steps = 3 * mail.length + 3;
    for (let at = 0; at < steps; at++) {
      const cloudflare = account(heldBy(from));
      cloudflare.stop(at);
      await assert.rejects(() => cloudflare.release(to), /^Error: stopped at/);
      assert.match(String(said.mock.calls.at(-1)?.arguments[0]), /app-sync, app-body/);
      cloudflare.stop(Number.POSITIVE_INFINITY);
      // The queue took a mail while it stood still. The Workers can be on two releases
      // now, so it must wait for the end of the next deploy.
      const mixed = cloudflare.state().paused.length === mail.length;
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

test("None leaves no consumer on the four queues", async () => {
  const cloudflare = account(heldBy("app"));
  await cloudflare.release("None");
  assert.deepEqual(cloudflare.state(), { paused: [], consumers: {} });
});

test("the same contract pauses nothing, also while a send is under way", async () => {
  const cloudflare = account(heldBy("app-sync"));
  cloudflare.keepContract();
  cloudflare.send(Number.POSITIVE_INFINITY);
  await cloudflare.release("SyncWorker");
  assert.deepEqual(cloudflare.log, ["deploy sync.jsonc", "deploy app.jsonc"]);
});

test("the same contract: a stop leaves the queues running, and the next release finishes", async () => {
  for (const at of [0, 1]) {
    const cloudflare = account(heldBy("app-sync"));
    cloudflare.keepContract();
    cloudflare.stop(at);
    await assert.rejects(() => cloudflare.release("SyncWorker"), /^Error: stopped at/);
    assert.deepEqual(cloudflare.state().paused, [], `at ${at}`);
    cloudflare.stop(Number.POSITIVE_INFINITY);
    await cloudflare.release("SyncWorker");
    assert.deepEqual(cloudflare.log, ["deploy sync.jsonc", "deploy app.jsonc"], `at ${at}`);
  }
});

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
