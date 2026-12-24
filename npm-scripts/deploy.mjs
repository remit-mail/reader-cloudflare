import { spawnSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { inWorkersBuilds, wrangler, wranglerOutput } from "./cf.mjs";
import { cfApi, r2ObjectText, resolveAccountId } from "./cf-api.mjs";
import { failOnHits, scanRepo } from "./check-no-config.mjs";
import { migrate } from "./db-migrate.mjs";
import {
  configLiterals,
  parseDeployConfig,
  readDeploySecrets,
  tofuVars,
} from "./deploy-config.mjs";
import { PROJECT } from "./env.mjs";
import { mailContractOf } from "./mail-contract.mjs";
import { oauthClientUpsertSql } from "./oauth-client.mjs";
import { releaseWorkers } from "./release.mjs";
import { repairFilterFromDomain } from "./repair-filter-from-domain.mjs";
import { grantRunner } from "./runner-grant.mjs";
import { DEV, PAUSED_FAMILIES, PROD, STAGES } from "./stages.mjs";
import { ensureStoreSecret } from "./store-secret.mjs";
import { BUILDER_SECRETS_BUCKET, requireEnv, tofuEnv, tofuInit, tofuRunner } from "./tofu.mjs";
import {
  JOBS_WRANGLER_DEPLOY_CONFIG,
  LOGIN_WRANGLER_DEPLOY_CONFIG,
  loginAuthSecretName,
  mcpAuthSecretName,
  SYNC_WRANGLER_DEPLOY_CONFIG,
  WRANGLER_DEPLOY_CONFIG,
  writeFirstJobsWranglerDeploy,
  writeJobsWranglerDeploy,
  writeLoginWranglerDeploy,
  writeSyncWranglerDeploy,
  writeWranglerDeploy,
} from "./wrangler-config.mjs";

const BUILDER_OBJECTS = [
  "CLOUDFLARE_TOFU_TOKEN",
  "TFSTATE_ACCESS_KEY_ID",
  "TFSTATE_SECRET_ACCESS_KEY",
];

if (!inWorkersBuilds) {
  console.error(
    "npm run deploy is the Workers Builds deploy command and runs only there (WORKERS_CI=1). Push to main to deploy.",
  );
  process.exit(2);
}

if (process.env.WORKERS_CI_BRANCH !== "main") {
  console.error(
    `npm run deploy applies infra and deploys only from main; this build is on ${process.env.WORKERS_CI_BRANCH || "an unknown branch"}. Turn off non-production branch builds.`,
  );
  process.exit(2);
}

delete process.env.WRANGLER_CI_OVERRIDE_NAME;
delete process.env.WRANGLER_CI_MATCH_TAG;

requireEnv(
  ["CLOUDFLARE_API_TOKEN", "DEPLOY_CONFIG"],
  "Workers Builds injects the token, and cloudflare-builds-bootstrap sets DEPLOY_CONFIG on the trigger",
);

const buildsToken = process.env.CLOUDFLARE_API_TOKEN;
const accountId = await resolveAccountId(buildsToken);
const objects = {};
for (const key of BUILDER_OBJECTS) {
  const object = await r2ObjectText(buildsToken, accountId, BUILDER_SECRETS_BUCKET, key);
  if (object.status === 404) {
    console.error(`${BUILDER_SECRETS_BUCKET} has no ${key}; run tofu-bootstrap ${PROJECT}`);
    process.exit(1);
  }
  if (!object.ok) {
    console.error(`reading ${key} from ${BUILDER_SECRETS_BUCKET} returned ${object.status}`);
    process.exit(1);
  }
  objects[key] = object.text.trim();
}

const config = {
  ...parseDeployConfig(process.env.DEPLOY_CONFIG, "the DEPLOY_CONFIG build variable"),
  ...(await readDeploySecrets(buildsToken, accountId)),
};
if (config.account_id !== accountId) {
  console.error(
    `DEPLOY_CONFIG names account ${config.account_id}, the Builds token deploys to ${accountId}`,
  );
  process.exit(1);
}
failOnHits(scanRepo(configLiterals(config)));
process.env.CLOUDFLARE_API_TOKEN = objects.CLOUDFLARE_TOFU_TOKEN;
process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
await grantRunner(objects.CLOUDFLARE_TOFU_TOKEN, accountId, config.zone_name);

const exitOnFailure = (status) => {
  if (status !== 0) process.exit(status);
};

// releaseWorkers says what stands still before the build ends, so it needs a throw.
const throwOnFailure = (what, status) => {
  if (status !== 0) throw new Error(`${what} exited with ${status}`);
};

const queueState = async (name) => {
  const get = (path) =>
    cfApi(objects.CLOUDFLARE_TOFU_TOKEN, "GET", `/accounts/${accountId}/queues${path}`);
  const queue = (await get(`?name=${name}`)).find(({ queue_name }) => queue_name === name);
  if (queue === undefined) throw new Error(`the account has no queue ${name}`);
  const { backlog_count } = await get(`/${queue.queue_id}/metrics`);
  return { paused: queue.settings.delivery_paused === true, backlog: backlog_count };
};

// A Worker that can't be reached or sends no contract gets the release that pauses the queues.
const sameContract = async ({ APP_URL, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET }) => {
  const live = await fetch(`${APP_URL}/api/config`, {
    redirect: "manual",
    headers: {
      "CF-Access-Client-Id": CF_ACCESS_CLIENT_ID,
      "CF-Access-Client-Secret": CF_ACCESS_CLIENT_SECRET,
    },
  }).catch(() => undefined);
  return live?.headers.get("x-remit-mail-contract") === mailContractOf();
};

const workerExists = async (name) =>
  (
    await cfApi(objects.CLOUDFLARE_TOFU_TOKEN, "GET", `/accounts/${accountId}/workers/scripts`)
  ).some(({ id }) => id === name);

const upsertOAuthClient = (outputs) => {
  const sql = oauthClientUpsertSql({
    clientId: outputs.login_oidc_client_id,
    secretHash: outputs.login_oidc_client_secret_hash,
    redirectUri: `https://${outputs.access_team_domain}/cdn-cgi/access/callback`,
    now: Date.now(),
  });
  return wrangler([
    "d1",
    "execute",
    outputs.login_d1_database_name,
    "--remote",
    "--config",
    LOGIN_WRANGLER_DEPLOY_CONFIG,
    "--command",
    sql,
  ]);
};

const liveBuild = async (hostname) => {
  const live = await fetch(`https://${hostname}/auth/jwks`, { redirect: "manual" }).catch(
    () => undefined,
  );
  return live?.headers.get("x-remit-build") ?? undefined;
};

// Production only gets a release that moved all mails on dev. So while dev is broken, production is
// still on an older one.
const devRunsProdRelease = async () => {
  const [dev, prod] = await Promise.all([
    liveBuild(config.dev_app_hostname),
    liveBuild(config.app_hostname),
  ]);
  return dev !== undefined && dev === prod;
};

const MOVE_STARTS_WITHIN_MS = 90_000;

// Asks the live release of dev for a move of made-up mails, so that a job runs while the Workers
// are replaced. smoke:dev says how it ended, and a move that does not start or end stops nothing.
// A broken release could hold the queue until Cloudflare ends the build after 20 minutes, so a
// deploy that repairs dev goes without. With another mail contract the mail object refuses the job,
// which then waits 300 s, so such a release goes without too.
const startMove = async (agent) => {
  if (!(await devRunsProdRelease())) {
    console.log("deploy: no move runs during this release, because dev is not on production's");
    return undefined;
  }
  if (!(await sameContract(agent))) return undefined;
  const { status, stdout } = spawnSync("npm", ["run", "--silent", "start-move:dev"], {
    // The live release serves an older commit than the one of this build.
    env: { ...process.env, ...agent, WORKERS_CI_COMMIT_SHA: undefined },
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    timeout: MOVE_STARTS_WITHIN_MS,
  });
  process.stdout.write(stdout);
  if (status === 0) return stdout.trim().split("\n").at(-1);
  console.log("deploy: no move runs during this release, because none started on the live one");
  return undefined;
};

const deployStage = async (stage) => {
  console.log(`deploy: stage ${stage}`);
  const tofu = await tofuRunner(
    tofuEnv({
      accountId,
      apiToken: objects.CLOUDFLARE_TOFU_TOKEN,
      accessKeyId: objects.TFSTATE_ACCESS_KEY_ID,
      secretAccessKey: objects.TFSTATE_SECRET_ACCESS_KEY,
      vars: tofuVars(config, stage),
    }),
  );
  tofu(tofuInit(stage));
  tofu(["apply", "-input=false", "-auto-approve"]);
  const outputs = Object.fromEntries(
    Object.entries(JSON.parse(tofu(["output", "-json"], "pipe"))).map(([name, { value }]) => [
      name,
      value,
    ]),
  );

  for (const name of [loginAuthSecretName(stage), mcpAuthSecretName(stage)]) {
    await ensureStoreSecret({
      token: objects.CLOUDFLARE_TOFU_TOKEN,
      accountId,
      storeId: outputs.secrets_store_id,
      name,
      comment: `better-auth secret of ${PROJECT}; delete it and deploy to rotate`,
    });
  }

  const rendered = writeWranglerDeploy(outputs, config, stage);
  console.log(`rendered ${WRANGLER_DEPLOY_CONFIG} for ${rendered.name} on ${outputs.app_hostname}`);
  const sync = writeSyncWranglerDeploy(outputs, config, stage);
  console.log(`rendered ${SYNC_WRANGLER_DEPLOY_CONFIG} for ${sync.name}`);
  const jobs = writeJobsWranglerDeploy(outputs, config, stage);
  if (!(await workerExists(jobs.name))) {
    writeFirstJobsWranglerDeploy(jobs);
    exitOnFailure(wrangler(["deploy", "--config", JOBS_WRANGLER_DEPLOY_CONFIG]));
    writeJobsWranglerDeploy(outputs, config, stage);
  }
  console.log(`rendered ${JOBS_WRANGLER_DEPLOY_CONFIG} for ${jobs.name}`);
  const login = writeLoginWranglerDeploy(outputs, config, stage);
  console.log(
    `rendered ${LOGIN_WRANGLER_DEPLOY_CONFIG} for ${login.name} on ${outputs.login_hostname}`,
  );

  exitOnFailure(migrate(WRANGLER_DEPLOY_CONFIG, outputs.d1_database_name));
  exitOnFailure(repairFilterFromDomain(WRANGLER_DEPLOY_CONFIG, outputs.d1_database_name));
  exitOnFailure(migrate(LOGIN_WRANGLER_DEPLOY_CONFIG, outputs.login_d1_database_name));
  exitOnFailure(upsertOAuthClient(outputs));
  exitOnFailure(wrangler(["deploy", "--config", LOGIN_WRANGLER_DEPLOY_CONFIG]));
  process.env.VITE_LOGIN_ORIGIN = `https://${outputs.login_hostname}`;
  const agent = {
    APP_URL: `https://${outputs.app_hostname}`,
    CF_ACCESS_CLIENT_ID: outputs.agent_client_id,
    CF_ACCESS_CLIENT_SECRET: outputs.agent_client_secret,
  };
  const released = ({ name, queues }, path) => ({
    name,
    config: path,
    consumes: queues.consumers.map(({ queue }) => queue),
  });
  const move = STAGES[stage].devMaintenance ? await startMove(agent) : undefined;
  await releaseWorkers({
    queues: PAUSED_FAMILIES.map((family) => outputs.queues[family]),
    sendQueue: outputs.queues.smtp,
    app: released(rendered, WRANGLER_DEPLOY_CONFIG),
    sync: released(sync, SYNC_WRANGLER_DEPLOY_CONFIG),
    jobs: released(jobs, JOBS_WRANGLER_DEPLOY_CONFIG),
    run: (args) => throwOnFailure(`wrangler ${args.join(" ")}`, wrangler(args)),
    output: wranglerOutput,
    queueState,
    wait,
    awaitRelease: () => throwOnFailure("await:release", npmRun("await:release", agent)),
    sameContract: () => sameContract(agent),
  });
  return { agent, loginUrl: `https://${outputs.login_hostname}`, move };
};

const npmRun = (script, env) => {
  const run = spawnSync("npm", ["run", "--silent", script], {
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
  if (run.error) throw run.error;
  return run.status ?? 1;
};

const dev = await deployStage(DEV);
const devTarget = { ...dev.agent, LOGIN_URL: dev.loginUrl };
exitOnFailure(npmRun("seed:dev", devTarget));
exitOnFailure(npmRun("smoke:dev", { ...devTarget, MOVE_BEFORE_RELEASE: dev.move }));

await deployStage(PROD);
