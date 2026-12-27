import assert from "node:assert/strict";
import { it } from "node:test";
import {
  configLiterals,
  deployConfigSchema,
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

const deployConfig = {
  account_id: "0".repeat(32),
  zone_name: "example.com",
  app_hostname: "app.example.com",
  dev_app_hostname: "dev.example.com",
  alert_email: "alerts@example.com",
  login_hostname: "login.example.com",
  dev_login_hostname: "dev-login.example.com",
  email_sender: "mail@one.example.com",
  dev_email_sender: "mail@two.example.com",
  operator_emails: ["operator@example.com"],
};
const onDev = deployConfigSchema.parse({
  ...deployConfig,
  dev_google_services: ["Calendar", "Mail"],
});

interface Binding {
  readonly binding: string;
  readonly secret_name: string;
}

const googleIn = (stage: string, google_client_in_store: boolean) => {
  const outputs = {
    queues: new Proxy({}, { get: (_, family) => `queue-${String(family)}` }),
    google_client_in_store,
  };
  return [
    renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, onDev, stage),
    renderSyncWrangler(readJsonc(SYNC_WRANGLER_CONFIG), outputs, onDev, stage),
    renderJobsWrangler(readJsonc(JOBS_WRANGLER_CONFIG), outputs, onDev, stage),
  ].map(({ vars, secrets_store_secrets }) => ({
    services: vars.GOOGLE_OAUTH_SERVICES,
    secrets: secrets_store_secrets
      .filter(({ binding }: Binding) => binding.startsWith("GOOGLE_"))
      .map(({ binding, secret_name }: Binding) => [binding, secret_name]),
  }));
};

const all = <T>(each: T) => [each, each, each];

it("gives all three Workers the client on the stage that has the setting, and on no other", () => {
  const secrets = [
    ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_ID"],
    ["GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_CLIENT_SECRET"],
  ];
  assert.deepEqual(googleIn(DEV, true), all({ services: "Calendar,Mail", secrets }));
  assert.deepEqual(googleIn(PROD, true), all({ services: undefined, secrets: [] }));
});

it("binds no secret that the Secrets Store doesn't have", () => {
  assert.deepEqual(googleIn(DEV, false), all({ services: "Calendar,Mail", secrets: [] }));
});

it("takes only what a client can offer, and keeps it from Tofu and the search of the repo", () => {
  const accepts = (google_services: string[]) =>
    deployConfigSchema.safeParse({ ...deployConfig, google_services }).success;
  assert.equal(accepts(["Calendar"]), true);
  assert.equal(accepts(["Mail"]), false);
  assert.equal(accepts([]), false);
  assert.equal(stageConfig(onDev, PROD).google_services, undefined);
  assert.deepEqual(tofuVars(onDev, DEV), tofuVars(deployConfig, DEV));
  assert.deepEqual(configLiterals(onDev), configLiterals(deployConfig));
});
