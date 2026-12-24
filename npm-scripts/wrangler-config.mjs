import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { queueFamilyOf } from "../src/queue/routing.ts";
import { MAIL_JOBS, MAIL_SERVER_FAMILIES, PROD, SEND_FAMILY, STAGES } from "./stages.mjs";

const root = join(import.meta.dirname, "..");

export const WRANGLER_CONFIG = join(root, "wrangler.jsonc");
export const SYNC_WRANGLER_CONFIG = join(root, "wrangler.sync.jsonc");
export const DURABLE_QUEUES_CONFIG = join(root, "e2e", "durable-queues.jsonc");
export const WRANGLER_DEPLOY_CONFIG = join(root, "wrangler.deploy.jsonc");
export const SYNC_WRANGLER_DEPLOY_CONFIG = join(root, "wrangler.sync.deploy.jsonc");

const stripJsonc = (text) => {
  let out = "";
  let inString = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    const next = text[at + 1];
    if (inString) {
      out += char;
      if (char === "\\") out += text[++at] ?? "";
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (at < text.length && text[at] !== "\n") at++;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      at = text.indexOf("*/", at + 2) + 1;
      if (at === 0) throw new Error("wrangler config has an unterminated block comment");
      continue;
    }
    out += char;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
};

export const readJsonc = (path) => JSON.parse(stripJsonc(readFileSync(path, "utf8")));

const APP_WORKER = "AppWorker";
const SYNC_WORKER = "SyncWorker";

const reachesMailServer = ({ queue }) => MAIL_SERVER_FAMILIES.includes(queueFamilyOf(queue));

// A queue takes one consumer, so the sync, body and mutation queues go to the Worker that
// mailJobs names, and to no other. The smtp queue is in the config of the app Worker only.
const consumersOn = (worker, { queues }, mailJobs) => {
  if (!MAIL_JOBS.includes(mailJobs)) {
    throw new Error(`unknown mailJobs ${mailJobs}; pick one of ${MAIL_JOBS.join(", ")}`);
  }
  const staysHere = ({ queue }) => mailJobs !== "None" && queueFamilyOf(queue) === SEND_FAMILY;
  return queues.consumers.filter(
    (consumer) => mailJobs === worker || !reachesMailServer(consumer) || staysHere(consumer),
  );
};

const writeConfig = (path, config) => writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);

// Each slot has its own copies, so two runs in one checkout do not share a setting.
export const e2eConfigsOf = (slot) => ({
  app: join(root, `wrangler.e2e.${slot}.jsonc`),
  sync: join(root, `wrangler.sync.e2e.${slot}.jsonc`),
  queues: join(root, "e2e", `durable-queues.e2e.${slot}.jsonc`),
});

// The rendered copies carry what a run decides: which Worker runs the mail jobs,
// and the vars, because `wrangler dev` gives its --var flags to the first Worker only.
export const writeWranglerE2e = (configs, vars, mailJobs) => {
  const render = (worker, base) => ({
    ...base,
    env: {
      e2e: {
        ...base.env.e2e,
        vars: { ...base.env.e2e.vars, ...vars },
        queues: { ...base.env.e2e.queues, consumers: consumersOn(worker, base, mailJobs) },
      },
    },
  });
  writeConfig(configs.app, render(APP_WORKER, readJsonc(WRANGLER_CONFIG)));
  writeConfig(configs.sync, render(SYNC_WORKER, readJsonc(SYNC_WRANGLER_CONFIG)));
};

// Takes the four queues out of both rendered copies. e2e/durable-queues.ts stands in
// for them, and `silentQueue` is one that takes a message and never answers.
export const writeDurableQueuesE2e = (configs, mailJobs, silentQueue, controlPort) => {
  const relay = readJsonc(DURABLE_QUEUES_CONFIG);
  const consumers = readJsonc(WRANGLER_CONFIG).queues.consumers.filter(reachesMailServer);
  relay.env.e2e.vars = {
    MAIL_JOBS: mailJobs,
    PAUSED_QUEUES_URL: `http://127.0.0.1:${controlPort}/queues/paused`,
    MAX_RETRIES: Object.fromEntries(
      consumers.map(({ queue, max_retries }) => [queue, max_retries]),
    ),
    ...(silentQueue && { SILENT_QUEUE: silentQueue }),
  };
  writeConfig(configs.queues, relay);
  for (const path of [configs.app, configs.sync]) {
    const config = readJsonc(path);
    const { e2e } = config.env;
    const { producers, consumers } = e2e.queues;
    e2e.services = [
      ...(e2e.services ?? []),
      ...producers.filter(reachesMailServer).map(({ binding, queue }) => ({
        binding,
        service: `${relay.name}-e2e`,
        entrypoint: "DurableQueue",
        props: { queue },
      })),
    ];
    e2e.queues = {
      producers: producers.filter((producer) => !reachesMailServer(producer)),
      consumers: consumers.filter((consumer) => !reachesMailServer(consumer)),
    };
    if (path === configs.app) config.main = "e2e/app-worker.ts";
    writeConfig(path, config);
  }
};

const only = (entries, binding, what) => {
  if (entries?.length !== 1 || entries[0].binding !== binding) {
    throw new Error(`wrangler.jsonc must carry exactly one ${what}, bound as ${binding}`);
  }
  return entries[0];
};

export const CAPTURED_MAIL_ENTRYPOINT = "CapturedMailReader";

const capturesLoginMail = (stage) => {
  const { captureLoginMail } = STAGES[stage];
  if (captureLoginMail && stage === PROD) {
    throw new Error("prod sends login mail; captureLoginMail must stay off for prod");
  }
  return captureLoginMail;
};

const opensDevMaintenance = (stage) => {
  const { devMaintenance } = STAGES[stage];
  if (devMaintenance && stage === PROD) {
    throw new Error("prod has real mail; devMaintenance must stay off for prod");
  }
  return devMaintenance;
};

export const mcpAuthSecretName = (stage) =>
  stage === PROD ? "MCP_AUTH_SECRET" : `${stage.toUpperCase()}_MCP_AUTH_SECRET`;

// What both Workers bind to the same resource.
const renderShared = (base, outputs, config, consumers) => {
  const queueOf = (queue) => {
    const name = outputs.queues[queueFamilyOf(queue)];
    if (name === undefined) throw new Error(`tofu outputs no queue for ${queue} in ${base.name}`);
    return name;
  };
  const database = only(base.d1_databases, "DB", "D1 database");
  const bucket = only(base.r2_buckets, "MAIL", "R2 bucket");
  const secret = base.secrets_store_secrets?.find(({ binding }) => binding === "MASTER_KEY");
  if (secret === undefined) {
    throw new Error(`${base.name} must carry a Secrets Store secret bound as MASTER_KEY`);
  }
  const microsoft = outputs.microsoft_oauth;
  const classification = outputs.classification_default;
  return {
    account_id: config.account_id,
    vars: {
      ...base.vars,
      PUBLIC_ORIGIN: `https://${outputs.app_hostname}`,
      ...(microsoft && { MSOAUTH_CLIENT_ID: microsoft.client_id }),
      ...(classification && { CLASSIFICATION_DEFAULT_PRESET: classification.preset }),
    },
    d1_databases: [
      { ...database, database_name: outputs.d1_database_name, database_id: outputs.d1_database_id },
    ],
    r2_buckets: [{ ...bucket, bucket_name: outputs.r2_bucket_name }],
    queues: {
      producers: base.queues.producers.map((producer) => ({
        ...producer,
        queue: queueOf(producer.queue),
      })),
      consumers: consumers.map((consumer) => ({
        ...consumer,
        queue: queueOf(consumer.queue),
        ...(consumer.dead_letter_queue && {
          dead_letter_queue: queueOf(consumer.dead_letter_queue),
        }),
      })),
    },
    secrets_store_secrets: [
      {
        ...secret,
        store_id: outputs.secrets_store_id,
        secret_name: outputs.master_key_secret_name,
      },
      ...(microsoft
        ? [
            {
              binding: "MSOAUTH_CLIENT_SECRET",
              store_id: outputs.secrets_store_id,
              secret_name: microsoft.secret_name,
            },
          ]
        : []),
      ...(classification
        ? [
            {
              binding: "CLASSIFICATION_DEFAULT_API_KEY",
              store_id: outputs.secrets_store_id,
              secret_name: classification.secret_name,
            },
          ]
        : []),
    ],
  };
};

export const renderWrangler = (base, outputs, config, stage, { mailJobs } = STAGES[stage]) => {
  const captureLoginMail = capturesLoginMail(stage);
  const devMaintenance = opensDevMaintenance(stage);
  const { env: _environments, routes: _routes, ...portable } = base;
  const shared = renderShared(base, outputs, config, consumersOn(APP_WORKER, base, mailJobs));
  return {
    ...portable,
    ...shared,
    name: outputs.worker_name,
    triggers: mailJobs === "None" ? { crons: [] } : base.triggers,
    durable_objects: {
      ...base.durable_objects,
      code_update_strategy: STAGES[stage].codeUpdate,
    },
    routes: [{ pattern: outputs.app_hostname, zone_name: config.zone_name, custom_domain: true }],
    vars: {
      ...shared.vars,
      ACCESS_TEAM_DOMAIN: outputs.access_team_domain,
      ACCESS_AUD: outputs.access_aud,
      LOGIN_ORIGIN: `https://${outputs.login_hostname}`,
      OPERATOR_EMAILS: config.operator_emails.join(","),
      AGENT_TENANT: outputs.agent_client_id,
      ...(devMaintenance && { DEV_MAINTENANCE: "on" }),
    },
    services: [
      {
        binding: "LOGIN_OPERATOR",
        service: outputs.login_worker_name,
        entrypoint: "LoginOperator",
      },
      ...(captureLoginMail
        ? [
            {
              binding: "LOGIN_MAIL",
              service: outputs.login_worker_name,
              entrypoint: CAPTURED_MAIL_ENTRYPOINT,
            },
          ]
        : []),
    ],
    secrets_store_secrets: [
      ...shared.secrets_store_secrets,
      {
        binding: "MCP_AUTH_SECRET",
        store_id: outputs.secrets_store_id,
        secret_name: mcpAuthSecretName(stage),
      },
    ],
  };
};

const TENANT_MAIL = "TENANT_MAIL";

export const renderSyncWrangler = (base, outputs, config, stage, { mailJobs } = STAGES[stage]) => {
  const { env: _environments, ...portable } = base;
  return {
    ...portable,
    ...renderShared(base, outputs, config, consumersOn(SYNC_WORKER, base, mailJobs)),
    name: `${outputs.worker_name}-sync`,
    durable_objects: {
      ...base.durable_objects,
      bindings: base.durable_objects.bindings.map((binding) =>
        binding.name === TENANT_MAIL ? { ...binding, script_name: outputs.worker_name } : binding,
      ),
    },
  };
};

export const writeWranglerDeploy = (outputs, config, stage) => {
  const rendered = renderWrangler(readJsonc(WRANGLER_CONFIG), outputs, config, stage);
  writeConfig(WRANGLER_DEPLOY_CONFIG, rendered);
  return rendered;
};

export const writeSyncWranglerDeploy = (outputs, config, stage) => {
  const rendered = renderSyncWrangler(readJsonc(SYNC_WRANGLER_CONFIG), outputs, config, stage);
  writeConfig(SYNC_WRANGLER_DEPLOY_CONFIG, rendered);
  return rendered;
};

export const LOGIN_WRANGLER_CONFIG = join(root, "packages", "login", "wrangler.jsonc");
export const LOGIN_WRANGLER_DEPLOY_CONFIG = join(
  root,
  "packages",
  "login",
  "wrangler.deploy.jsonc",
);

export const loginAuthSecretName = (stage) =>
  stage === PROD ? "LOGIN_AUTH_SECRET" : `${stage.toUpperCase()}_LOGIN_AUTH_SECRET`;

export const renderLoginWrangler = (base, outputs, config, stage) => {
  const captureLoginMail = capturesLoginMail(stage);
  const {
    env: _environments,
    routes: _routes,
    send_email: _sendEmail,
    services: _services,
    ...portable
  } = base;
  const database = only(base.d1_databases, "DB", "D1 database");
  const email = only(
    (base.send_email ?? []).map((binding) => ({ ...binding, binding: binding.name })),
    "EMAIL",
    "send_email binding",
  );
  return {
    ...portable,
    name: outputs.login_worker_name,
    account_id: config.account_id,
    routes: [{ pattern: outputs.login_hostname, zone_name: config.zone_name, custom_domain: true }],
    vars: {
      LOGIN_ORIGIN: `https://${outputs.login_hostname}`,
      READER_ORIGIN: `https://${outputs.app_hostname}`,
      LOGIN_OIDC_CLIENT_ID: outputs.login_oidc_client_id,
      EMAIL_SENDER: outputs.email_sender,
      OPERATOR_EMAILS: config.operator_emails.join(","),
      ...(captureLoginMail && { MAIL_CAPTURE: "on" }),
    },
    d1_databases: [
      {
        ...database,
        database_name: outputs.login_d1_database_name,
        database_id: outputs.login_d1_database_id,
      },
    ],
    ...(!captureLoginMail && {
      send_email: [{ name: email.name, allowed_sender_addresses: [outputs.email_sender] }],
    }),
    services: [
      {
        binding: "OPERATOR_SETTINGS",
        service: outputs.worker_name,
        entrypoint: "OperatorSettings",
      },
    ],
    secrets_store_secrets: [
      {
        binding: "LOGIN_AUTH_SECRET",
        store_id: outputs.secrets_store_id,
        secret_name: loginAuthSecretName(stage),
      },
    ],
  };
};

export const writeLoginWranglerDeploy = (outputs, config, stage) => {
  const rendered = renderLoginWrangler(readJsonc(LOGIN_WRANGLER_CONFIG), outputs, config, stage);
  writeConfig(LOGIN_WRANGLER_DEPLOY_CONFIG, rendered);
  return rendered;
};
