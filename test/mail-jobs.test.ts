import assert from "node:assert/strict";
import { test } from "node:test";
import { MAIL_JOBS, MAIL_SERVER_FAMILIES, STAGES } from "../npm-scripts/stages.mjs";
import {
  readJsonc,
  renderSyncWrangler,
  renderWrangler,
  SYNC_WRANGLER_CONFIG,
  WRANGLER_CONFIG,
} from "../npm-scripts/wrangler-config.mjs";

const families = [...MAIL_SERVER_FAMILIES, "fanout", "dlq"];
const outputs = {
  worker_name: "app",
  queues: Object.fromEntries(families.map((family) => [family, `app-${family}`])),
};
const config = { operator_emails: [] };

const render = (mailJobs: string) => {
  const settings = { ...STAGES.prod, mailJobs };
  const app = renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, "prod", settings);
  const sync = renderSyncWrangler(
    readJsonc(SYNC_WRANGLER_CONFIG),
    outputs,
    config,
    "prod",
    settings,
  );
  const consumed = (rendered: { queues: { consumers: { queue: string }[] } }) =>
    rendered.queues.consumers.map(({ queue }) => queue);
  return { app: consumed(app), sync: consumed(sync), crons: app.triggers.crons };
};

const mail = MAIL_SERVER_FAMILIES.map((family: string) => `app-${family}`);
const always = ["app-fanout", "app-dlq"];

const expected = {
  None: { app: always, sync: [], ticks: false },
  AppWorker: { app: [...mail, ...always], sync: [], ticks: true },
  SyncWorker: { app: always, sync: mail, ticks: true },
};

for (const mailJobs of MAIL_JOBS as (keyof typeof expected)[]) {
  test(`${mailJobs} gives each queue at most one consumer, on the Worker it names`, () => {
    const { app, sync, crons } = render(mailJobs);
    const { ticks, ...consumers } = expected[mailJobs];
    assert.deepEqual({ app, sync }, consumers);
    assert.equal(crons.length > 0, ticks);
  });
}

test("a mailJobs nobody knows never renders a config without consumers", () => {
  assert.throws(() => render("SyncWorkr"), /unknown mailJobs/);
});
