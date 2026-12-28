import assert from "node:assert/strict";
import { it } from "node:test";
import {
  configLiterals,
  deployConfigSchema,
  signInSecretsOf,
  tofuVars,
} from "../../npm-scripts/deploy-config.mjs";
import { DEV, PROD } from "../../npm-scripts/stages.mjs";
import {
  JOBS_WRANGLER_CONFIG,
  readJsonc,
  renderJobsWrangler,
  renderSyncWrangler,
  renderWrangler,
  SYNC_WRANGLER_CONFIG,
  WRANGLER_CONFIG,
} from "../../npm-scripts/wrangler-config.mjs";

const deployConfig = {
  account_id: "0".repeat(32),
  zone_name: "remit.test",
  app_hostname: "app.remit.test",
  dev_app_hostname: "dev.remit.test",
  alert_email: "alerts@remit.test",
  login_hostname: "login.remit.test",
  dev_login_hostname: "dev-login.remit.test",
  email_sender: "mail@one.remit.test",
  dev_email_sender: "mail@two.remit.test",
  operator_emails: ["operator@remit.test"],
};
const onBoth = {
  ...deployConfigSchema.parse({
    ...deployConfig,
    google_services: ["Calendar", "Mail"],
    dev_google_services: ["Calendar"],
  }),
  msoauth: { client_id: "microsoft-client", client_secret: "microsoft-secret" },
};

interface Binding {
  readonly binding: string;
  readonly secret_name: string;
}

const signInsIn = (config: object, stage: string, sign_in_secrets: string[]) => {
  const outputs = {
    queues: new Proxy({}, { get: (_, family) => `queue-${String(family)}` }),
    sign_in_secrets,
  };
  return [
    renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, stage),
    renderSyncWrangler(readJsonc(SYNC_WRANGLER_CONFIG), outputs, config, stage),
    renderJobsWrangler(readJsonc(JOBS_WRANGLER_CONFIG), outputs, config, stage),
  ].map(({ vars, secrets_store_secrets }) => ({
    services: Object.fromEntries(
      Object.entries(vars).filter(([name]) => name.endsWith("_SERVICES")),
    ),
    secrets: secrets_store_secrets
      .filter(({ binding }: Binding) => binding.includes("OAUTH"))
      .map(({ binding, secret_name }: Binding) => [binding, secret_name]),
  }));
};

const all = <T>(each: T) => [each, each, each];

const GOOGLE = ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"];
const MICROSOFT = ["MSOAUTH_CLIENT_ID", "MSOAUTH_CLIENT_SECRET"];

it("asks the Secrets Store for the clients of the providers that are on for a stage", () => {
  assert.deepEqual(signInSecretsOf(onBoth, PROD), [...MICROSOFT, ...GOOGLE]);
  assert.deepEqual(signInSecretsOf(onBoth, DEV), GOOGLE);
  assert.deepEqual(signInSecretsOf(deployConfig, PROD), []);
});

it("gives all three Workers the services of a stage and the secrets that are there", () => {
  assert.deepEqual(
    signInsIn(onBoth, PROD, GOOGLE),
    all({
      services: { MSOAUTH_SERVICES: "Mail", GOOGLE_OAUTH_SERVICES: "Calendar,Mail" },
      secrets: GOOGLE.map((name) => [name, name]),
    }),
  );
  assert.deepEqual(
    signInsIn(onBoth, DEV, []),
    all({ services: { GOOGLE_OAUTH_SERVICES: "Calendar" }, secrets: [] }),
  );
});

it("takes only services that exist, and keeps them from Tofu and the search of the repo", () => {
  const accepts = (google_services: string[]) =>
    deployConfigSchema.safeParse({ ...deployConfig, google_services }).success;
  assert.equal(accepts(["Contacts"]), false);
  assert.equal(accepts([]), false);
  const { msoauth: _client, ...config } = onBoth;
  assert.deepEqual(tofuVars(config, DEV), tofuVars(deployConfig, DEV));
  assert.deepEqual(configLiterals(config), configLiterals(deployConfig));
});
