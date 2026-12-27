// Makes TypeSafe Jev over OpenRouter the default mail classifier of prod. A person runs it, with
// OPENROUTER_API_KEY in the environment. A secret only ever goes through a pipe or an encrypted
// connection: never into an argument, the output or a file that this script writes.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { isDeepStrictEqual } from "node:util";
import { ClassificationAdapterShape } from "@remit/domain-enums";
import {
  CLASSIFIER_LABELS,
  CLASSIFIER_SAMPLE_MESSAGE,
  classifyWithProvider,
} from "@remit/mailbox-service/classifier";
import { r2ObjectText } from "./cf-api.mjs";
import { DEPLOY_SECRETS_OBJECT, fetchBuildsDeployConfig } from "./deploy-config.mjs";
import { DOTFILES } from "./dotfiles-secret.mjs";
import { PROJECT, parseEnv } from "./env.mjs";
import { BUILDER_SECRETS_BUCKET } from "./tofu.mjs";

const ROOT = join(import.meta.dirname, "..");
const BASE_URL = "https://openrouter.ai/api";
const MODEL = "typesafe/jev-1.14";
const DEPLOY_SECRETS = `${PROJECT}-deploy-secrets`;

const stop = (message) => {
  console.error(`${message}\nNothing was changed.`);
  process.exit(1);
};

// JSON.parse and zod can quote what they read, so neither error reaches the output.
const parseObject = (text, source) => {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    stop(`${source} is empty or not JSON.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    stop(`${source} is not a JSON object.`);
  }
  if (Object.keys(value).length === 0) stop(`${source} is an empty object.`);
  return value;
};

const output = (command, args) => {
  const run = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (run.status !== 0) stop(`${command} ${args.join(" ")} failed.`);
  return run.stdout.trim();
};

// dotfiles-key writes to a path, and the path of a pipe keeps the plaintext off the disk.
const decrypt = (name) => {
  const pipe = 'dotfiles-key decrypt "$1" -o /dev/fd/3 3>&1 >/dev/null | cat';
  const run = spawnSync("bash", ["-o", "pipefail", "-c", pipe, "bash", name], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (run.status !== 0 || run.stdout === "") stop(`dotfiles-key could not decrypt ${name}.`);
  return run.stdout;
};

const liveCommit = async (hostname) => {
  const url = `https://${hostname}/.well-known/oauth-authorization-server`;
  const commit = (await fetch(url)).headers.get("x-remit-build") ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit)) stop("Production does not say which commit it runs.");
  return commit;
};

// Runs the schema of the commit itself, so an old or a newer checkout doesn't matter.
const schemaOf = async (commit) => {
  mkdirSync(join(ROOT, ".tmp"), { recursive: true });
  const tree = mkdtempSync(join(ROOT, ".tmp", "released-"));
  output("bash", [
    "-o",
    "pipefail",
    "-c",
    'git -C "$1" archive "$2" | tar -x -C "$3"',
    "bash",
    ROOT,
    commit,
    tree,
  ]);
  const { deploySecretsSchema } = await import(join(tree, "npm-scripts", "deploy-config.mjs"));
  rmSync(tree, { recursive: true });
  return deploySecretsSchema;
};

const askJev = async (apiKey) => {
  const send = globalThis.fetch;
  let heard = "no answer";
  globalThis.fetch = async (...request) => {
    const response = await send(...request);
    heard = `status ${response.status}`;
    heard += `: ${await response.clone().text()}`;
    return response;
  };
  const provider = {
    adapterShape: ClassificationAdapterShape.DecisionApi,
    baseUrl: BASE_URL,
    model: MODEL,
    apiKey,
  };
  const result = await classifyWithProvider(
    { provider, labels: CLASSIFIER_LABELS, message: CLASSIFIER_SAMPLE_MESSAGE },
    { logger: { warn: () => {} } },
  );
  globalThis.fetch = send;
  if (!result.ok) {
    stop(`${MODEL} failed (${result.kind}), ${heard.replaceAll(apiKey, "[key]")}`);
  }
  const [best] = result.scores.toSorted((a, b) => b.confidence - a.confidence);
  console.log(`${MODEL} answers: ${best.label}, ${best.confidence}, in ${result.latencyMs} ms`);
};

const apiKey = process.env.OPENROUTER_API_KEY?.trim();
if (!apiKey) stop("OPENROUTER_API_KEY is not set.");
delete process.env.OPENROUTER_API_KEY;
const classification = { preset: "Jev", api_key: apiKey, base_url: BASE_URL, model: MODEL };

const builds = fetchBuildsDeployConfig();
if (!builds.fetched) stop(builds.reason);
const live = await liveCommit(builds.config.app_hostname);
output("git", ["-C", ROOT, "fetch", "-q", "origin"]);
// The next build takes main, which can be another commit than the live one.
const schemas = [];
for (const commit of [live, "origin/main"]) {
  const schema = await schemaOf(commit);
  if (!schema.safeParse({ classification }).success) {
    stop(
      `The deploy of ${commit} does not accept model and base_url for the classifier yet, so storing them would break every deploy. Run this again when the release that accepts them is live.`,
    );
  }
  schemas.push(schema);
}
console.log(`production runs ${live.slice(0, 7)}, which accepts the new fields`);

await askJev(apiKey);

// tofu-bootstrap also stores the runner token and the state keys that dotfiles holds, so an old
// checkout of dotfiles would put old ones back.
output("git", ["-C", DOTFILES, "fetch", "-q"]);
if (output("git", ["-C", DOTFILES, "log", "--format=%h", "HEAD..@{upstream}", "--", "secrets"])) {
  stop(`${DOTFILES} misses newer secrets. Run git pull there first.`);
}
const kept = parseObject(decrypt(DEPLOY_SECRETS), `${DEPLOY_SECRETS} in dotfiles`);
const runnerToken = parseEnv(decrypt(`${PROJECT}-tofu-token`)).CLOUDFLARE_TOFU_TOKEN;
const stored = await r2ObjectText(
  runnerToken,
  builds.config.account_id,
  BUILDER_SECRETS_BUCKET,
  DEPLOY_SECRETS_OBJECT,
);
if (!stored.ok) stop(`Reading ${DEPLOY_SECRETS_OBJECT} from the bucket returned ${stored.status}.`);
const inUse = parseObject(stored.text, `${DEPLOY_SECRETS_OBJECT} in the bucket`);
const withoutClassifier = ({ classification: _, ...rest }) => rest;
if (!isDeepStrictEqual(withoutClassifier(kept), withoutClassifier(inUse))) {
  stop("dotfiles and the bucket hold different deploy secrets besides the classifier.");
}
const merged = { ...inUse, classification };
if (!schemas.every((schema) => schema.safeParse(merged).success)) {
  stop("The deploy would refuse the merged secrets.");
}

const terminal = createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});
await terminal.question(
  "While the next deploy runs, the running Workers send the new key to the old provider for a few minutes, unless /admin already holds the new provider. Enter stores the key, Ctrl-C stops: ",
);
terminal.close();

// In a session of its own, so Ctrl-C or a closed terminal can't cut the write in two.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
const { CLOUDFLARE_BOOTSTRAP_TOKEN: _, CLOUDFLARE_TOFU_TOKEN: __, ...env } = process.env;
const write = spawn(
  "bash",
  ["-c", 'cat | tofu-bootstrap "$1" --debug-token-exists --secrets /dev/stdin', "bash", PROJECT],
  { detached: true, stdio: ["pipe", "inherit", "inherit"], env },
);
write.stdin.end(JSON.stringify(merged));
const [status] = await once(write, "close");
if (status !== 0) {
  console.error(
    "tofu-bootstrap did not finish. dotfiles and the bucket each hold the old secrets or the new ones, whole. Run this again.",
  );
  process.exit(1);
}
console.log(`The new classifier is stored. The next production build makes it live:
  npm run builds         wait until no build is running
  npm run builds:retry   then start one; any merge to main does the same
A classifier set on /admin, or by a person for their own account, still goes first.`);
