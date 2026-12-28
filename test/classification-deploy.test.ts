import assert from "node:assert/strict";
import { it } from "node:test";
import { configLiterals, deploySecretsSchema, tofuVars } from "../npm-scripts/deploy-config.mjs";
import { PROD } from "../npm-scripts/stages.mjs";

const classification = {
  preset: "OpenAiCompatible",
  api_key: "a-classifier-key",
  model: "a-model",
  base_url: "https://classifier.example.com/v1",
};

it("accepts the shared classifier of earlier releases and gives it to nobody", () => {
  const config = { operator_emails: [], ...deploySecretsSchema.parse({ classification }) };
  assert.deepEqual(Object.keys(tofuVars(config, PROD)), ["TF_VAR_project", "TF_VAR_stage"]);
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
