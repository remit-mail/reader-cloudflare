import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

const KEY = "made-up-openrouter-key";
const RUNNER = "made-up-runner-token";
const OLD = {
  msoauth: { client_id: "made-up-id", client_secret: "made-up-ms-secret" },
  classification: { preset: "Mistral", api_key: "made-up-old-key" },
};
const SECRETS = [KEY, RUNNER, "made-up-ms-secret", "made-up-old-key"];
const NEW = {
  ...OLD,
  classification: {
    preset: "Jev",
    api_key: KEY,
    base_url: "https://openrouter.ai/api",
    model: "typesafe/jev-1.14",
  },
};
const ANSWER = {
  answers: {
    label: {
      type: "choice",
      choice: "Newsletter",
      confidence: 0.9,
      probabilities: { Newsletter: 0.9, Marketing: 0.1 },
    },
  },
};
const CONFIG = {
  account_id: "0".repeat(32),
  zone_name: "example.test",
  app_hostname: "mail.example.test",
  dev_app_hostname: "dev.example.test",
  alert_email: "ops@example.test",
  login_hostname: "login.example.test",
  dev_login_hostname: "login-dev.example.test",
  email_sender: "remit@send.example.test",
  dev_email_sender: "remit@send-dev.example.test",
  operator_emails: ["ops@example.test"],
};

// Stands in for the released commit: strict, like the real schema.
const released = (fields: string) => `import { z } from "zod";
export const deploySecretsSchema = z.strictObject({
  msoauth: z.strictObject({ client_id: z.string(), client_secret: z.string() }).optional(),
  classification: z.strictObject({ preset: z.string(), api_key: z.string(), ${fields} }).optional(),
});`;

// With a pipe named "go", tofu-bootstrap waits until the test writes to it.
const TOOLS = {
  gh: 'cat "$FAKE/projects"',
  git: 'case "$*" in *" archive "*) tar -c -C "$FAKE/released" . ;; *" log "*) cat "$FAKE/behind" ;; esac',
  "dotfiles-key": 'cat "$FAKE/$2.txt" > "$4"',
  "tofu-bootstrap": `echo writing
if [ -p "$FAKE/go" ]; then read -r < "$FAKE/go"; fi
cat "$4" > "$FAKE/written"`,
};

const NETWORK = `import { readFileSync, writeFileSync } from "node:fs";
const answer = (name) => {
  const { status, body } = JSON.parse(readFileSync(process.env.FAKE + "/" + name, "utf8"));
  return new Response(JSON.stringify(body), { status });
};
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input);
  if (hostname === "mail.example.test")
    return new Response("{}", { headers: { "x-remit-build": "a".repeat(40) } });
  if (hostname === "api.cloudflare.com") return answer("bucket");
  if (hostname !== "openrouter.ai") throw new Error("no stand-in for " + hostname);
  writeFileSync(process.env.FAKE + "/asked", JSON.stringify({ url: input, body: init.body }));
  return answer("jev");
};`;

describe("classifier:jev", () => {
  let fake: string;
  const at = (name: string) => join(fake, name);
  const put = (name: string, value: unknown) =>
    writeFileSync(at(name), typeof value === "string" ? value : JSON.stringify(value));
  const read = (name: string) => JSON.parse(readFileSync(at(name), "utf8"));

  beforeEach(() => {
    fake = mkdtempSync(join(tmpdir(), "classifier-jev-"));
    mkdirSync(at("bin"));
    mkdirSync(at("released/npm-scripts"), { recursive: true });
    for (const [tool, script] of Object.entries(TOOLS)) {
      put(`bin/${tool}`, `#!/bin/bash\necho "$0 $*" >> "$FAKE/arguments"\n${script}\n`);
      chmodSync(at(`bin/${tool}`), 0o755);
    }
    const environment = { DEPLOY_CONFIG: JSON.stringify(CONFIG) };
    put("network.mjs", NETWORK);
    put("released/npm-scripts/deploy-config.mjs", released("model: z.string(), base_url: z.url()"));
    put("projects", { projects: { app: { worker: "reader-cloudflare", environment } } });
    put("behind", "");
    put("jev", { status: 200, body: ANSWER });
    put("bucket", { status: 200, body: OLD });
    put("reader-cloudflare-deploy-secrets.txt", OLD);
    put("reader-cloudflare-tofu-token.txt", `CLOUDFLARE_TOFU_TOKEN=${RUNNER}\n`);
  });

  afterEach(() => rmSync(fake, { recursive: true }));

  const run = async (whileWriting: (pid: number) => void = () => {}) => {
    const child = spawn(process.execPath, ["npm-scripts/classifier-jev.mjs"], {
      detached: true,
      env: {
        PATH: `${at("bin")}:${process.env.PATH}`,
        HOME: fake,
        FAKE: fake,
        NODE_OPTIONS: `--import=${at("network.mjs")}`,
        OPENROUTER_API_KEY: KEY,
      },
    });
    let output = "";
    const hear = (chunk: Buffer) => {
      output += chunk;
      if (`${chunk}`.includes("writing\n")) whileWriting(child.pid ?? 0);
    };
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    child.stdin.end("\n");
    const [status] = await once(child, "close");
    const seen = output + readFileSync(at("arguments"), "utf8");
    for (const secret of SECRETS) assert.ok(!seen.includes(secret), `shows ${secret}`);
    return { status, output };
  };

  const refuses = async (message: RegExp) => {
    const { status, output } = await run();
    assert.equal(status, 1, output);
    assert.match(output, message);
    assert.match(output, /Nothing was changed/);
    assert.equal(existsSync(at("written")), false);
  };

  it("replaces only the classifier, after Jev has answered", async () => {
    const { status, output } = await run();
    assert.equal(status, 0, output);
    assert.deepEqual(read("written"), NEW);
    const asked = read("asked");
    assert.equal(asked.url, "https://openrouter.ai/api/v1/systemone");
    assert.equal(JSON.parse(asked.body).model, "typesafe/jev-1.14");
  });

  it("finishes a run that stopped between dotfiles and the bucket", async () => {
    put("reader-cloudflare-deploy-secrets.txt", NEW);
    assert.equal((await run()).status, 0);
    assert.deepEqual(read("written"), NEW);
  });

  it("finishes the write when Ctrl-C comes halfway", async () => {
    execFileSync("mkfifo", [at("go")]);
    const { status, output } = await run((pid) => {
      process.kill(-pid, "SIGINT");
      put("go", "\n");
    });
    assert.equal(status, 0, output);
    assert.deepEqual(read("written"), NEW);
  });

  it("refuses before it asks Jev while the release doesn't take the fields", async () => {
    put("released/npm-scripts/deploy-config.mjs", released(""));
    await refuses(/does not accept model and base_url/);
    assert.equal(existsSync(at("asked")), false);
  });

  it("shows what the provider answers, without the key", async () => {
    put("jev", { status: 402, body: { error: { message: `no credit for ${KEY}` } } });
    await refuses(/status 402: .*no credit for \[key\]/);
  });

  it("refuses an answer that reader can't read", async () => {
    put("jev", { status: 200, body: { choices: [] } });
    await refuses(/Unparseable/);
  });

  it("never takes missing, broken or different secrets for none", async () => {
    const secrets = "reader-cloudflare-deploy-secrets.txt";
    const broken: [string, RegExp][] = [
      ["", /could not decrypt/],
      ["{}", /is an empty object/],
      ["made-up-old-key", /is empty or not JSON/],
      [JSON.stringify({ classification: OLD.classification }), /different deploy secrets/],
    ];
    for (const [text, message] of broken) {
      put(secrets, text);
      await refuses(message);
    }
    rmSync(at(secrets));
    await refuses(/could not decrypt/);
    put(secrets, OLD);
    put("bucket", { status: 404, body: {} });
    await refuses(/returned 404/);
  });

  it("refuses when dotfiles misses newer secrets", async () => {
    put("behind", "abc1234\n");
    await refuses(/git pull/);
  });
});
