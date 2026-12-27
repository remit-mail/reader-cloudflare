import assert from "node:assert/strict";
import { it } from "node:test";
import {
  configLiterals,
  deploySecretsSchema,
  stageConfig,
  tofuVars,
} from "../npm-scripts/deploy-config.mjs";
import { DEV, PROD } from "../npm-scripts/stages.mjs";
import {
  JOBS_WRANGLER_CONFIG,
  readJsonc,
  renderJobsWrangler,
  renderSyncWrangler,
  renderWrangler,
  SYNC_WRANGLER_CONFIG,
  WRANGLER_CONFIG,
} from "../npm-scripts/wrangler-config.mjs";

const classification = {
  preset: "OpenAiCompatible",
  api_key: "a-classifier-key",
  model: "a-model",
  base_url: "https://classifier.example.com/v1",
};
const config = { operator_emails: [], ...deploySecretsSchema.parse({ classification }) };

it("gives a shared classifier to none of the three Workers", () => {
  const { api_key: _key, ...settings } = classification;
  const outputs = {
    queues: new Proxy({}, { get: (_, family) => `queue-${String(family)}` }),
    classification_default: { ...settings, secret_name: "CLASSIFICATION_DEFAULT_API_KEY" },
  };
  for (const rendered of [
    renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, PROD),
    renderSyncWrangler(readJsonc(SYNC_WRANGLER_CONFIG), outputs, config, PROD),
    renderJobsWrangler(readJsonc(JOBS_WRANGLER_CONFIG), outputs, config, PROD),
  ]) {
    assert.doesNotMatch(JSON.stringify(rendered), /classif|a-model|OpenAiCompatible/i);
  }
});

it("still gives it to Tofu, which would otherwise delete the key", () => {
  assert.deepEqual(JSON.parse(tofuVars(config, PROD).TF_VAR_classification), classification);
  assert.equal("classification" in stageConfig(config, DEV), false);
});

it("keeps only the key out of the repo", () => {
  const literals = configLiterals({
    alert_email: "alerts@example.com",
    operator_emails: [],
    email_sender: "mail@example.com",
    dev_email_sender: "mail@example.org",
    classification,
  });
  assert.ok(literals.includes(classification.api_key));
  assert.equal(literals.includes(classification.model), false);
  assert.equal(literals.includes(classification.base_url), false);
});
