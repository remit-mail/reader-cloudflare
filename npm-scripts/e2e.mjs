import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "./env.mjs";
import { MAIL_JOBS, PROD, STAGES } from "./stages.mjs";
import { e2eConfigsOf, writeDurableQueuesE2e, writeWranglerE2e } from "./wrangler-config.mjs";

const READER_REPO = "https://github.com/remit-mail/reader.git";
const READER_REF = "518d0c0cdcb322f615fdd419c490c71479d824f0";
const READER_PATHS = [
  "deploy/vps/docker-compose.dovecot.yml",
  "deploy/vps/e2e.env",
  "docker/test/",
  "packages/e2e/src/",
];
const MASTER_KEY_STORE = "00000000000000000000000000000000";
const READY_TIMEOUT_MS = 180_000;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const e2eDir = join(root, "e2e");
const readerDir = join(e2eDir, ".reader");
const bin = (name) => join(root, "node_modules", ".bin", name);

const slot = (
  process.env.E2E_SLOT ?? `wt-${createHash("sha1").update(root).digest("hex").slice(0, 8)}`
)
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .slice(0, 40);
const project = `rcf-e2e-${slot}`;
const stateDir = join(root, ".tmp", "e2e", slot);
const configs = e2eConfigsOf(slot);
const wranglerLog = join(stateDir, "wrangler.log");
const loginStateDir = join(stateDir, "login");

const onPath = (name) =>
  (process.env.PATH ?? "").split(delimiter).some((dir) => {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

const capped = onPath("cap");
const withCap = (command, args) => (capped ? ["cap", [command, ...args]] : [command, args]);

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
  }
};

// Playwright runs async so the event loop stays free for the control server.
const runAsync = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (status) =>
      status === 0
        ? resolve()
        : reject(new Error(`${command} ${args.join(" ")} exited with ${status}`)),
    );
  });

const output = (command, args, options = {}) =>
  spawnSync(command, args, { cwd: root, encoding: "utf8", ...options }).stdout?.trim() ?? "";

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

const fetchReader = () => {
  const git = (...args) => run("git", ["-C", readerDir, ...args]);
  if (
    existsSync(join(readerDir, ".git")) &&
    output("git", ["-C", readerDir, "rev-parse", "HEAD"]) === READER_REF
  ) {
    return;
  }
  rmSync(readerDir, { recursive: true, force: true });
  mkdirSync(readerDir, { recursive: true });
  git("init", "--quiet");
  git("remote", "add", "origin", READER_REPO);
  git("sparse-checkout", "set", "--no-cone", ...READER_PATHS);
  git("fetch", "--quiet", "--depth", "1", "origin", READER_REF);
  git("checkout", "--quiet", "FETCH_HEAD");
};

// Wrangler says it listens, then holds the first request until its Worker is up.
const waitForReady = async (url, wrangler) => {
  const signal = AbortSignal.timeout(READY_TIMEOUT_MS);
  const exited = once(wrangler, "exit").then(([code]) => {
    throw new Error(`wrangler dev exited with ${code}`);
  });
  const listening = once(wrangler, "message", { signal }).then(([message]) => {
    const { event } = JSON.parse(message);
    if (event !== "DEV_SERVER_READY") throw new Error(`wrangler dev sent ${event}`);
  });
  await Promise.race([listening, exited]);
  const response = await Promise.race([fetch(url, { signal }), exited]);
  if (!response.ok) throw new Error(`wrangler dev answered ${response.status} at ${url}`);
};

const matching = (marker) => output("pgrep", ["-f", "--", marker]).split(/\s+/).filter(Boolean);

const processGroups = (pids) =>
  pids.length === 0
    ? []
    : output("ps", ["-o", "pgid=", "-p", pids.join(",")])
        .split(/\s+/)
        .filter(Boolean)
        .map(Number);

const signalGroups = (groups, signal) => {
  for (const group of groups) {
    try {
      process.kill(-group, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
};

const stop = async (child, marker) => {
  const groups = new Set([child.pid, ...processGroups(matching(marker))]);
  signalGroups(groups, "SIGTERM");
  const deadline = Date.now() + 10_000;
  while (matching(marker).length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  signalGroups(new Set([...groups, ...processGroups(matching(marker))]), "SIGKILL");
};

// A spec restarts `wrangler dev` through this loopback server to evict every
// Durable Object mid-run; the restart keeps the same --persist-to and ports. With
// ?mailJobs= that Worker runs the mail jobs from there on, and the queues keep
// their messages from the first such restart to the one without it. ?silentQueue=
// names a queue that takes a message and never answers, so its sender hangs.
// POST /queues/pause?queue= and /queues/resume?queue= pause and resume a queue of
// e2e/durable-queues.ts, which reads GET /queues/paused before each delivery.
const serveControl = (port, restartWrangler) =>
  new Promise((resolve, reject) => {
    let restarting = Promise.resolve();
    const paused = new Set();
    const server = createHttpServer((request, response) => {
      const reply = (status, body) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/queues/")) {
        const queue = url.searchParams.get("queue");
        if (url.pathname === "/queues/pause") paused.add(queue);
        if (url.pathname === "/queues/resume") paused.delete(queue);
        return reply(200, [...paused]);
      }
      if (request.method !== "POST" || url.pathname !== "/wrangler/restart") {
        return reply(404, { error: `no ${request.method} ${request.url}` });
      }
      const started = Date.now();
      restarting = restarting
        .then(() => restartWrangler(url.searchParams))
        .then(
          () => reply(200, { restartedInMs: Date.now() - started }),
          (error) => reply(500, { error: error instanceof Error ? error.message : String(error) }),
        );
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

const main = async () => {
  // The old place stays the way back, so E2E_MAIL_JOBS=AppWorker runs every spec there.
  const runsJobs = process.env.E2E_MAIL_JOBS ?? STAGES[PROD].mailJobs;
  if (!MAIL_JOBS.includes(runsJobs)) throw new Error(`unknown E2E_MAIL_JOBS ${runsJobs}`);
  // E2E_JOBS_QUEUES=fanout runs every spec with that queue in the jobs Worker, as on dev.
  const jobsQueues =
    process.env.E2E_JOBS_QUEUES?.split(",").filter(Boolean) ?? STAGES[PROD].jobsQueues;
  const started = Date.now();
  fetchReader();
  const readerEnv = readEnvFile(join(readerDir, "deploy/vps/e2e.env"));
  const [
    workerPort,
    inspectorPort,
    imapPort,
    smtpPort,
    smtpHttpPort,
    rejectingSmtpPort,
    rejectingSmtpHttpPort,
    microsoftPort,
    xoauth2ImapPort,
    xoauth2SmtpPort,
    faultImapPort,
    faultControlPort,
    faultSmtpPort,
    faultSmtpControlPort,
    harnessControlPort,
    loginPort,
    loginInspectorPort,
  ] = await Promise.all(Array.from({ length: 17 }, freePort));
  const commit = output("git", ["rev-parse", "HEAD"]);
  const env = {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
    // The app and login Workers bind to each other through this run's own registry.
    WRANGLER_REGISTRY_PATH: join(stateDir, "registry"),
    VITE_LOGIN_ORIGIN: `http://127.0.0.1:${loginPort}`,
    E2E_COMMIT: commit,
    E2E_BASE_URL: `http://127.0.0.1:${workerPort}`,
    E2E_LOGIN_BASE_URL: `http://127.0.0.1:${loginPort}`,
    E2E_HTTP_PORT: String(workerPort),
    E2E_IMAP_HOST: "127.0.0.1",
    E2E_IMAP_PORT: String(imapPort),
    E2E_IMAP_STACK_PORT: String(imapPort),
    E2E_IMAP_PASSWORD: readerEnv.E2E_IMAP_PASSWORD,
    E2E_IMAP_NAMED_TRASH_HOST: "127.0.0.1",
    E2E_IMAP_NAMED_TRASH_PORT: String(imapPort),
    E2E_SMTP_HOST: "127.0.0.1",
    E2E_SMTP_PORT: String(smtpPort),
    E2E_SMTP_STACK_PORT: String(smtpPort),
    E2E_SMTP_HTTP_PORT: String(smtpHttpPort),
    E2E_SMTP_REJECT_HOST: "127.0.0.1",
    E2E_SMTP_REJECT_PORT: String(rejectingSmtpPort),
    E2E_SMTP_REJECT_STACK_PORT: String(rejectingSmtpPort),
    E2E_SMTP_REJECT_HTTP_PORT: String(rejectingSmtpHttpPort),
    E2E_SMTP_REJECT_ALLOWED_RECIPIENTS: readerEnv.E2E_SMTP_REJECT_ALLOWED_RECIPIENTS,
    E2E_MSOAUTH_TOKEN_PORT: String(microsoftPort),
    E2E_XOAUTH2_IMAP_PORT: String(xoauth2ImapPort),
    E2E_XOAUTH2_SMTP_PORT: String(xoauth2SmtpPort),
    E2E_FAULT_IMAP_PORT: String(faultImapPort),
    E2E_FAULT_CONTROL_PORT: String(faultControlPort),
    E2E_FAULT_SMTP_PORT: String(faultSmtpPort),
    E2E_FAULT_SMTP_CONTROL_PORT: String(faultSmtpControlPort),
    E2E_HARNESS_CONTROL_PORT: String(harnessControlPort),
    E2E_QUEUE_PORT: "0",
    E2E_WRANGLER_LOG: wranglerLog,
  };
  const shimServer = (port) => ({ host: "127.0.0.1", port, tls: false, startTls: false });
  const msOAuthOverrides = {
    tokenEndpoint: `http://127.0.0.1:${microsoftPort}/token`,
    imapServer: shimServer(xoauth2ImapPort),
    smtpServer: shimServer(xoauth2SmtpPort),
  };
  const compose = (...args) =>
    run("docker", ["compose", "-p", project, "-f", join(e2eDir, "compose.yml"), ...args], {
      env,
    });

  console.log(`e2e: slot ${slot}, project ${project}, worker on ${env.E2E_BASE_URL}`);
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  let wrangler;
  let login;
  let log;
  let control;
  let xoauth2;
  const faultProxies = [];
  try {
    compose(
      "up",
      "--detach",
      "--wait",
      "dovecot",
      "mailpit",
      "mailpit-rejecting",
      "fake-microsoft",
    );
    run(...withCap("npm", ["run", "build"]), { env });
    run(
      bin("wrangler"),
      [
        "d1",
        "migrations",
        "apply",
        "reader-cloudflare",
        "--local",
        "--env",
        "e2e",
        "--persist-to",
        stateDir,
      ],
      { env },
    );
    run(
      bin("wrangler"),
      [
        "d1",
        "migrations",
        "apply",
        "reader-cloudflare-login",
        "--local",
        "--env",
        "e2e",
        "--config",
        "packages/login/wrangler.jsonc",
        "--persist-to",
        loginStateDir,
      ],
      { env },
    );
    const now = Date.now();
    run(
      bin("wrangler"),
      [
        "d1",
        "execute",
        "reader-cloudflare-login",
        "--local",
        "--env",
        "e2e",
        "--config",
        "packages/login/wrangler.jsonc",
        "--persist-to",
        loginStateDir,
        "--command",
        `INSERT INTO user (id, name, email, email_verified, created_at, updated_at, banned, two_factor_enabled) VALUES ('e2e@remit.test', 'e2e@remit.test', 'e2e@remit.test', 1, ${now}, ${now}, 0, 0), ('e2e-person', 'person@remit.test', 'person@remit.test', 1, ${now}, ${now}, 0, 0)`,
      ],
      { env },
    );
    const createLocalSecret = (name, value, persistTo = stateDir) =>
      run(
        bin("wrangler"),
        [
          "secrets-store",
          "secret",
          "create",
          MASTER_KEY_STORE,
          "--name",
          name,
          "--scopes",
          "workers",
          "--value",
          value,
          "--persist-to",
          persistTo,
        ],
        { env },
      );
    createLocalSecret("MASTER_KEY", randomBytes(32).toString("base64"));
    createLocalSecret("MSOAUTH_CLIENT_SECRET", readerEnv.MSOAUTH_CLIENT_SECRET);
    createLocalSecret("MCP_AUTH_SECRET", randomBytes(32).toString("base64"));
    createLocalSecret("LOGIN_AUTH_SECRET", randomBytes(32).toString("base64"), loginStateDir);
    xoauth2 = spawn(process.execPath, [join(e2eDir, "xoauth2-shim.mjs")], {
      cwd: root,
      env,
      stdio: "inherit",
    });
    for (const ports of [
      [faultImapPort, imapPort, faultControlPort],
      [faultSmtpPort, smtpPort, faultSmtpControlPort],
    ]) {
      faultProxies.push(
        spawn(process.execPath, [join(e2eDir, "fault-proxy.mjs"), ...ports.map(String)], {
          cwd: root,
          env,
          stdio: "inherit",
        }),
      );
    }
    const vars = {
      PUBLIC_ORIGIN: env.E2E_BASE_URL,
      LOGIN_ORIGIN: env.E2E_LOGIN_BASE_URL,
      MSOAUTH_CLIENT_ID: readerEnv.MSOAUTH_CLIENT_ID,
      MSOAUTH_OVERRIDES: JSON.stringify(msOAuthOverrides),
    };
    log = openSync(wranglerLog, "w");
    const wranglerArgs = (durableQueues) => [
      "dev",
      "--config",
      configs.app,
      "--config",
      configs.sync,
      "--config",
      configs.jobs,
      ...(durableQueues ? ["--config", configs.queues] : []),
      "--env",
      "e2e",
      "--ip",
      "127.0.0.1",
      "--port",
      String(workerPort),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      stateDir,
      "--show-interactive-dev-session=false",
      "--test-scheduled",
    ];
    const spawnWrangler = (command, args) =>
      spawn(command, args, { cwd: root, env, detached: true, stdio: ["ignore", log, log, "ipc"] });
    const startWrangler = async (query = new URLSearchParams()) => {
      const switchedTo = query.get("mailJobs");
      const durableQueues = switchedTo !== null;
      writeWranglerE2e(configs, vars, { mailJobs: switchedTo ?? runsJobs, jobsQueues });
      if (durableQueues) {
        writeDurableQueuesE2e(configs, switchedTo, query.get("silentQueue"), harnessControlPort);
      }
      wrangler = spawnWrangler(...withCap(bin("wrangler"), wranglerArgs(durableQueues)));
      await waitForReady(`${env.E2E_BASE_URL}/`, wrangler);
    };
    await startWrangler();
    login = spawnWrangler(
      ...withCap(bin("wrangler"), [
        "dev",
        "--config",
        "packages/login/wrangler.jsonc",
        "--env",
        "e2e",
        "--ip",
        "127.0.0.1",
        "--port",
        String(loginPort),
        "--inspector-port",
        String(loginInspectorPort),
        "--persist-to",
        loginStateDir,
        "--var",
        `LOGIN_ORIGIN:${env.E2E_LOGIN_BASE_URL}`,
        "--var",
        `READER_ORIGIN:${env.E2E_BASE_URL}`,
        "--show-interactive-dev-session=false",
        "--test-scheduled",
      ]),
    );
    await waitForReady(`${env.E2E_LOGIN_BASE_URL}/sign-in`, login);
    control = await serveControl(harnessControlPort, async (query) => {
      await stop(wrangler, `--inspector-port ${inspectorPort}`);
      await startWrangler(query);
    });
    await runAsync(
      ...withCap(bin("playwright"), [
        "test",
        "-c",
        join(e2eDir, "playwright.config.ts"),
        "--workers",
        "1",
        ...process.argv.slice(2),
      ]),
      { env },
    );
    console.log(`e2e: passed in ${Math.round((Date.now() - started) / 1000)}s`);
  } finally {
    control?.close();
    if (wrangler !== undefined) await stop(wrangler, `--inspector-port ${inspectorPort}`);
    if (login !== undefined) await stop(login, `--inspector-port ${loginInspectorPort}`);
    if (log !== undefined) closeSync(log);
    xoauth2?.kill();
    for (const proxy of faultProxies) proxy.kill();
    compose("down", "--volumes", "--remove-orphans");
    console.log(`e2e: wrangler log at ${wranglerLog}`);
  }
};

main().catch((error) => {
  console.error(`e2e: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
