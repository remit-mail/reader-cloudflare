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

it("opens dev maintenance on dev only, and refuses the flag for production", (t) => {
  assert.equal(render(DEV).vars.DEV_MAINTENANCE, "on");
  assert.equal("DEV_MAINTENANCE" in render(PROD).vars, false);

  const prod = STAGES[PROD];
  t.after(() => {
    STAGES[PROD] = prod;
  });
  STAGES[PROD] = { ...prod, devMaintenance: true };
  assert.throws(() => render(PROD), /devMaintenance must stay off/);
});
