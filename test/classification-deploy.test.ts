import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
import { classificationDefaultFromDeployment } from "../src/classification-default";

const presetAndKey = { preset: "Mistral", api_key: "a-classifier-key" };
const classification = {
  preset: "OpenAiCompatible",
  api_key: "a-classifier-key",
  model: "a-model",
  base_url: "https://classifier.example.com/v1",
};
type Fields = Record<string, unknown>;

const infra = (file: string) => readFileSync(new URL(`../infra/${file}`, import.meta.url), "utf8");

const attributesIn = (file: string, block: RegExp) => {
  const body = infra(file).match(block)?.[1];
  assert.ok(body, `${file} has no ${block}`);
  return [...body.matchAll(/^\s+(\w+)\s+=/gm)].map(([, name]) => String(name));
};

// CI has no Tofu, so this stands in for it: an attribute that the type of the variable or the
// output leaves out is lost, and an optional one that isn't set comes out as null.
const throughTofu = (config: Fields) => {
  const taken = attributesIn(
    "variables.tf",
    /variable "classification" \{\s*type = object\(\{(.*?)\}\)/s,
  );
  const given = attributesIn(
    "outputs.tf",
    /output "classification_default" \{.*?\? \{(.*?)\} : null/s,
  );
  const variable: Fields = JSON.parse(tofuVars(config, PROD).TF_VAR_classification);
  return {
    ...Object.fromEntries(
      given.filter((name) => taken.includes(name)).map((name) => [name, variable[name] ?? null]),
    ),
    secret_name: "CLASSIFICATION_DEFAULT_API_KEY",
  };
};

const renderedFor = (secret: Fields) => {
  const config = { operator_emails: [], ...deploySecretsSchema.parse({ classification: secret }) };
  const outputs = {
    queues: new Proxy({}, { get: (_, family) => `queue-${String(family)}` }),
    classification_default: throughTofu(config),
  };
  return [
    renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, PROD),
    renderSyncWrangler(readJsonc(SYNC_WRANGLER_CONFIG), outputs, config, PROD),
    renderJobsWrangler(readJsonc(JOBS_WRANGLER_CONFIG), outputs, config, PROD),
  ];
};

const defaultOf = ({ vars }: { vars: Fields }) =>
  classificationDefaultFromDeployment({
    ...vars,
    CLASSIFICATION_DEFAULT_API_KEY: { get: async () => classification.api_key },
  });

it("brings the model and the address of the secrets object to all three Workers", async () => {
  for (const rendered of renderedFor(classification)) {
    const value = await defaultOf(rendered);
    assert.equal(value.state, "Configured");
    assert.deepEqual(
      { presetId: value.presetId, model: value.model, baseUrl: value.baseUrl },
      { presetId: "OpenAiCompatible", model: "a-model", baseUrl: classification.base_url },
    );
    assert.equal(JSON.stringify(rendered).includes(classification.api_key), false);
  }
});

it("renders only the preset for a deployment that sets neither", () => {
  for (const { vars } of renderedFor(presetAndKey)) {
    assert.deepEqual(
      Object.entries(vars).filter(([name]) => name.startsWith("CLASSIFICATION_")),
      [["CLASSIFICATION_DEFAULT_PRESET", "Mistral"]],
    );
  }
});

it("refuses a default that would keep the app from loading, and an address without https", () => {
  const accepts = (secret: Fields) =>
    deploySecretsSchema.safeParse({ classification: secret }).success;
  assert.equal(accepts(presetAndKey), true);
  assert.equal(accepts({ ...classification, base_url: "http://classifier.example.com/v1" }), false);
  assert.equal(accepts({ ...classification, base_url: undefined }), false);
  assert.equal(accepts({ ...presetAndKey, preset: "Nobody" }), false);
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
  assert.equal("classification" in stageConfig({ classification }, DEV), false);
});
