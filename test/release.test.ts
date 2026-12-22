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
const each = (value: unknown) => Object.fromEntries(mail.map((queue) => [queue, value]));

// Stands in for wrangler and the account behind it: a queue takes one consumer, and a
// deploy adds the consumers of its config and removes none.
const account = (consumers: Record<string, string> = {}) => {
  const paused = new Set<string>();
  const log: string[] = [];
  let stopAt = Number.POSITIVE_INFINITY;
  const step = (name: string) => {
    if (log.length === stopAt) throw new Error(`stopped at ${name}`);
    log.push(name);
  };

  const release = (mailJobs: MailJobs) => {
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
    releaseWorkers({
      mailJobs,
      queues: mail,
      app: { name: rendered["app.jsonc"].name, config: "app.jsonc" },
      sync: { name: rendered["sync.jsonc"].name, config: "sync.jsonc" },
      run: (args: string[]) => {
        const command = args.slice(0, -2);
        const path = args.at(-1) as keyof typeof rendered;
        step([...command, ...(command[0] === "deploy" ? [path] : [])].join(" "));
        if (command[0] === "deploy") {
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
        return JSON.stringify(script === undefined ? [] : [{ script }]);
      },
      awaitRelease: () => step("await the release"),
    });
  };

  return {
    log,
    release,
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
  test(`to ${to}: pauses, hands over all four queues, deploys, waits, resumes`, () => {
    const cloudflare = account(each(from) as Record<string, string>);
    cloudflare.release(to);
    assert.deepEqual(cloudflare.log, [
      ...mail.map((queue) => `queues pause-delivery ${queue}`),
      ...mail.map((queue) => `queues consumer worker remove ${queue} ${from}`),
      "deploy app.jsonc",
      "deploy sync.jsonc",
      "await the release",
      ...mail.map((queue) => `queues resume-delivery ${queue}`),
    ]);
    assert.deepEqual(cloudflare.state(), { paused: [], consumers: each(consumer) });
  });

  test(`to ${to}: a second deploy finishes one that stopped at any step`, (t) => {
    const said = t.mock.method(console, "error", () => undefined);
    const steps = 3 * mail.length + 3;
    for (let at = 0; at < steps; at++) {
      const cloudflare = account(each(from) as Record<string, string>);
      cloudflare.stop(at);
      assert.throws(() => cloudflare.release(to), /^Error: stopped at/);
      assert.match(String(said.mock.calls.at(-1)?.arguments[0]), /app-sync, app-body/);
      cloudflare.stop(Number.POSITIVE_INFINITY);
      cloudflare.release(to);
      assert.deepEqual(cloudflare.state(), { paused: [], consumers: each(consumer) }, `at ${at}`);
    }
  });
}

test("a consumer of the Worker that mailJobs names stays", () => {
  const cloudflare = account(each("app-sync") as Record<string, string>);
  cloudflare.release("SyncWorker");
  assert.deepEqual(
    cloudflare.log.filter((command) => command.includes("remove")),
    [],
  );
});

test("None leaves no consumer on the four queues", () => {
  const cloudflare = account(each("app") as Record<string, string>);
  cloudflare.release("None");
  assert.deepEqual(cloudflare.state(), { paused: [], consumers: {} });
});
