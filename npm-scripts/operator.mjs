import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT } from "./env.mjs";
import { STAGES, stageSuffix } from "./stages.mjs";

// The Workers that `npm run e2e` and `npm run e2e:login` run on this machine.
const LOCAL = "e2e";
const TARGETS = [...Object.keys(STAGES), LOCAL];

const LOGIN = { worker: "-login", entrypoint: "LoginOperator" };
const APP = { worker: "", entrypoint: "OperatorSettings" };

const VERBS = {
  invite: { ...LOGIN, method: "invitePerson", takes: ["email"] },
  "revoke-invite": { ...LOGIN, method: "revokeInvite", takes: ["email"] },
  disable: { ...LOGIN, method: "disablePerson", takes: ["email"] },
  enable: { ...LOGIN, method: "enablePerson", takes: ["email"] },
  "reset-factors": { ...LOGIN, method: "resetFactors", takes: ["email"] },
  "mail-points": { ...APP, method: "mailPoints", takes: ["email", "time"] },
  "restore-mail": { ...APP, method: "restoreMail", takes: ["email", "bookmark"] },
};

const [stage, verb, ...args] = process.argv.slice(2);
const command = Object.hasOwn(VERBS, verb ?? "") ? VERBS[verb] : undefined;

if (
  !TARGETS.includes(stage) ||
  command === undefined ||
  args.length !== command.takes.length ||
  args.includes("")
) {
  const verbs = Object.entries(VERBS).map(([name, { takes }]) =>
    [`  ${name}`, ...takes.map((what) => `<${what}>`)].join(" "),
  );
  console.error([`Usage: npm run operator -- <${TARGETS.join("|")}> <verb>`, ...verbs].join("\n"));
  process.exit(2);
}

// Only the answer goes to stdout. Wrangler reads this when it loads.
process.env.WRANGLER_LOG ??= "error";
const { getPlatformProxy } = await import("wrangler");

const directory = mkdtempSync(join(tmpdir(), "operator-"));
const configPath = join(directory, "wrangler.json");
const service =
  stage === LOCAL
    ? `${PROJECT}${command.worker}-${LOCAL}`
    : `${PROJECT}${stageSuffix(stage)}${command.worker}`;
writeFileSync(
  configPath,
  JSON.stringify({
    name: `${service}-operator`,
    compatibility_date: "2026-10-01",
    services: [
      {
        binding: "WORKER",
        service,
        entrypoint: command.entrypoint,
        remote: stage !== LOCAL,
      },
    ],
  }),
);

const timesReadable = (key, value) =>
  ["at", "newestChange"].includes(key) && value !== null ? new Date(value).toISOString() : value;

try {
  const { env, dispose } = await getPlatformProxy({ configPath, persist: false });
  try {
    const answer = await env.WORKER[command.method](...args);
    console.log(JSON.stringify(answer, timesReadable, 2));
    if (!answer.ok) process.exitCode = 1;
  } finally {
    await dispose();
  }
} finally {
  rmSync(directory, { recursive: true });
}
