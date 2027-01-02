import assert from "node:assert/strict";
import { it } from "node:test";
import { DEV, PROD, STAGES } from "../npm-scripts/stages.mjs";
import {
  JOBS_WRANGLER_CONFIG,
  readJsonc,
  renderJobsWrangler,
  renderWrangler,
  WRANGLER_CONFIG,
} from "../npm-scripts/wrangler-config.mjs";

const outputs = { queues: new Proxy({}, { get: (_, family) => `queue-${String(family)}` }) };
const config = { operator_emails: [] };

const render = (stage: string) =>
  renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, stage);

const renderJobs = (stage: string, settings = {}) =>
  renderJobsWrangler(readJsonc(JOBS_WRANGLER_CONFIG), outputs, config, stage, {
    ...STAGES[stage as keyof typeof STAGES],
    ...settings,
  });

it("opens dev maintenance on dev only", () => {
  assert.equal(render(DEV).vars.DEV_MAINTENANCE, "on");
  assert.equal("DEV_MAINTENANCE" in render(PROD).vars, false);
});

it("refuses to render dev maintenance for prod", (t) => {
  t.after(() => Object.assign(STAGES[PROD], { devMaintenance: false }));
  Object.assign(STAGES[PROD], { devMaintenance: true });
  assert.throws(() => render(PROD), /must stay off for prod/);
});

it("sends in the jobs Worker, and on dev to a mail server that refuses every mail", () => {
  const sends = (stage: string) => {
    const { queues, vars } = renderJobs(stage);
    return {
      takesSends: queues.consumers.some(({ queue }: { queue: string }) => queue === "queue-smtp"),
      refuses: vars.REFUSING_MAIL_SERVER,
    };
  };
  assert.deepEqual(sends(DEV), { takesSends: true, refuses: "on" });
  assert.deepEqual(sends(PROD), { takesSends: true, refuses: undefined });
});

it("refuses to render a mail server that refuses mail for prod", () => {
  assert.throws(() => renderJobs(PROD, { refusingMailServer: true }), /must stay off for prod/);
});

it("refuses to render a stage without real mailboxes that could reach a real mail server", () => {
  assert.throws(() => renderJobs(DEV, { refusingMailServer: false }), /needs refusingMailServer/);
  assert.doesNotThrow(() =>
    renderJobs(DEV, { refusingMailServer: false, jobsQueues: ["fanout", "dlq"] }),
  );
});

it("lets a request finish before prod's tenant object takes new code", () => {
  assert.deepEqual(render(PROD).durable_objects.code_update_strategy, { mode: "deferred" });
});
