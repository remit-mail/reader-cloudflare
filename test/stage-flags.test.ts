import assert from "node:assert/strict";
import { it } from "node:test";
import { DEV, PROD, STAGES } from "../npm-scripts/stages.mjs";
import { readJsonc, renderWrangler, WRANGLER_CONFIG } from "../npm-scripts/wrangler-config.mjs";

const render = (stage: string) =>
  renderWrangler(
    readJsonc(WRANGLER_CONFIG),
    { queues: new Proxy({}, { get: (_, family) => `queue-${String(family)}` }) },
    { operator_emails: [] },
    stage,
  );

it("opens dev maintenance on dev only", () => {
  assert.equal(render(DEV).vars.DEV_MAINTENANCE, "on");
  assert.equal("DEV_MAINTENANCE" in render(PROD).vars, false);
});

it("refuses to render dev maintenance for prod", (t) => {
  t.after(() => Object.assign(STAGES[PROD], { devMaintenance: false }));
  Object.assign(STAGES[PROD], { devMaintenance: true });
  assert.throws(() => render(PROD), /must stay off for prod/);
});

it("lets a request finish before prod's tenant object takes new code", () => {
  assert.deepEqual(render(PROD).durable_objects.code_update_strategy, { mode: "deferred" });
});
