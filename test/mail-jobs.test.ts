import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAIL_JOBS,
  MAIL_SERVER_FAMILIES,
  PAUSED_FAMILIES,
  SEND_FAMILY,
  STAGES,
} from "../npm-scripts/stages.mjs";
import {
  JOBS_WRANGLER_CONFIG,
  readJsonc,
  renderJobsWrangler,
  renderSyncWrangler,
  renderWrangler,
  SYNC_WRANGLER_CONFIG,
  WRANGLER_CONFIG,
} from "../npm-scripts/wrangler-config.mjs";

const outputs = {
  worker_name: "app",
  queues: Object.fromEntries(
    [...PAUSED_FAMILIES, "calendar"].map((family) => [family, `app-${family}`]),
  ),
};
const config = { operator_emails: [] };

const render = (mailJobs: string, jobsQueues: string[] = []) => {
  const settings = { ...STAGES.prod, mailJobs, jobsQueues };
  const app = renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, "prod", settings);
  const sync = renderSyncWrangler(
    readJsonc(SYNC_WRANGLER_CONFIG),
    outputs,
    config,
    "prod",
    settings,
  );
  const jobs = renderJobsWrangler(
    readJsonc(JOBS_WRANGLER_CONFIG),
    outputs,
    config,
    "prod",
    settings,
  );
  const consumed = (rendered: { queues: { consumers: { queue: string }[] } }) =>
    rendered.queues.consumers.map(({ queue }) => queue);
  return {
    app: consumed(app),
    sync: consumed(sync),
    jobs: consumed(jobs),
    crons: { app: app.triggers.crons, jobs: jobs.triggers.crons },
  };
};

const mail = MAIL_SERVER_FAMILIES.map((family: string) => `app-${family}`);
const send = `app-${SEND_FAMILY}`;
const always = ["app-fanout", "app-dlq"];

const expected = {
  None: { app: always, sync: [], ticks: false },
  SyncWorker: { app: [send, ...always], sync: mail.filter((queue) => queue !== send), ticks: true },
};

for (const mailJobs of MAIL_JOBS as (keyof typeof expected)[]) {
  test(`${mailJobs} gives each queue at most one consumer`, () => {
    const { app, sync, crons } = render(mailJobs);
    const { ticks, ...consumers } = expected[mailJobs];
    assert.deepEqual({ app, sync }, consumers);
    // An empty list takes a timer away. Without one, Cloudflare keeps the timer it has.
    assert.deepEqual(crons, { app: [], jobs: ticks ? ["*/5 * * * *"] : [] });
  });
}

test("a mailJobs nobody knows never renders a config without consumers", () => {
  assert.throws(() => render("SyncWorkr"), /unknown mailJobs/);
});

test("a queue on the list of the jobs Worker leaves the app Worker, and the calendar queue is always there", () => {
  const { app, jobs } = render("SyncWorker", ["fanout"]);
  assert.deepEqual({ app, jobs }, { app: [send, "app-dlq"], jobs: ["app-fanout", "app-calendar"] });
  const onProd = render("SyncWorker", STAGES.prod.jobsQueues);
  assert.deepEqual([onProd.app, onProd.jobs], [[], [send, ...always, "app-calendar"]]);
  assert.deepEqual(render("SyncWorker").jobs, ["app-calendar"]);
  const withoutSends = render("SyncWorker", ["fanout", "dlq"]);
  assert.deepEqual([withoutSends.app, withoutSends.jobs], [[send], [...always, "app-calendar"]]);
});

test("a queue that the jobs Worker can't take never loses its consumer", () => {
  assert.throws(() => render("SyncWorker", ["body"]), /can't consume every queue of body/);
});

test("the jobs Worker calls itself and has no public address", () => {
  const { name, services, workers_dev, preview_urls, ...rendered } = renderJobsWrangler(
    readJsonc(JOBS_WRANGLER_CONFIG),
    outputs,
    config,
    "prod",
  );
  assert.deepEqual(services, [{ binding: "SELF", service: name }]);
  assert.deepEqual({ workers_dev, preview_urls }, { workers_dev: false, preview_urls: false });
  assert.equal("routes" in rendered || "route" in rendered, false);
});

test("each stage has a Workflow of its own, which every Worker starts in the jobs Worker", () => {
  const boundOn = (stage: string, worker_name: string) =>
    [
      renderWrangler(readJsonc(WRANGLER_CONFIG), { ...outputs, worker_name }, config, stage),
      renderSyncWrangler(
        readJsonc(SYNC_WRANGLER_CONFIG),
        { ...outputs, worker_name },
        config,
        stage,
      ),
      renderJobsWrangler(
        readJsonc(JOBS_WRANGLER_CONFIG),
        { ...outputs, worker_name },
        config,
        stage,
      ),
    ].map(({ workflows: [workflow] }) => [workflow?.name, workflow?.script_name]);
  assert.deepEqual(boundOn("prod", "app"), [
    ["app-calendar-jobs", "app-jobs"],
    ["app-calendar-jobs", "app-jobs"],
    ["app-calendar-jobs", undefined],
  ]);
  assert.deepEqual(boundOn("dev", "app-dev"), [
    ["app-dev-calendar-jobs", "app-dev-jobs"],
    ["app-dev-calendar-jobs", "app-dev-jobs"],
    ["app-dev-calendar-jobs", undefined],
  ]);
});
