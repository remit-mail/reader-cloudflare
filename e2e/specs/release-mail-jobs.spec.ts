import { setTimeout as wait } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { releaseWorkers } from "../../npm-scripts/release.mjs";
import { waitFor } from "../.reader/packages/e2e/src/api.js";
import { appendMessages, listServerSubjects } from "../.reader/packages/e2e/src/imap.js";
import { countAcceptedMessages } from "../.reader/packages/e2e/src/smtp-sink.js";
import {
  backlogOf,
  deadLettersOf,
  logged,
  mailStoreOf,
  queueConsumesOf,
  rowsIn,
} from "./local-store.js";
import { IN_FLIGHT, outcomeOf, proxied, proxy } from "./smtp-proxy.js";
import {
  connectImapAccount,
  connectSendingAccount,
  eraseTenant,
  type Json,
  mintIdentity,
  tenantJson,
} from "./tenant.js";

const PROGRESS = 100;
const QUEUE_SETTLE_MS = 8_000;

const requiredPort = (name: string): number => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set; run \`npm run e2e\``);
  return Number(value);
};

const harness = `http://127.0.0.1:${requiredPort("E2E_HARNESS_CONTROL_PORT")}`;

// Every object stops, as on a release, and the messages stay in their queues. Returns the time after.
const restart = async (query = ""): Promise<number> => {
  const response = await fetch(`${harness}/wrangler/restart${query}`, { method: "POST" });
  if (!response.ok) throw new Error(`restart failed: ${response.status} ${await response.text()}`);
  return Date.now();
};

const keepingQueues = (faults: Record<string, string> = {}): Promise<number> =>
  restart(`?${new URLSearchParams({ queues: "durable", ...faults })}`);

interface Stored {
  readonly mails: number;
  readonly uids: number;
  readonly bodies: number;
}

const storedIn = (accountId: string): Stored => {
  const [row] = rowsIn(
    mailStoreOf(accountId),
    "select count(*) as mails, count(distinct message.uid) as uids, count(message.body_storage_key) as bodies from message join mailbox using (mailbox_id) where mailbox.account_id = ? and mailbox.full_path = 'INBOX'",
    accountId,
  );
  return { mails: Number(row?.mails), uids: Number(row?.uids), bodies: Number(row?.bodies) };
};

const progressOf = ({ mails, bodies }: Stored): number => mails + bodies;

const importUntil = (accountId: string, progress: number): Promise<Stored> =>
  waitFor(
    async () => storedIn(accountId),
    (stored) => progressOf(stored) >= progress,
    { timeoutMs: 180_000, intervalMs: 100, what: `the import to reach ${progress}` },
  );

const subjectsIn = async (json: Json, accountId: string): Promise<string[]> => {
  const { items } = await json<{ items?: { mailboxId: string; fullPath: string }[] }>(
    "GET",
    `/accounts/${accountId}/mailboxes`,
  );
  const inbox = items?.find((mailbox) => mailbox.fullPath === "INBOX");
  if (inbox === undefined) throw new Error("the account has no INBOX");
  const subjects: string[] = [];
  let token: string | undefined;
  do {
    const query = new URLSearchParams(token === undefined ? {} : { continuationToken: token });
    const page = await json<{ items?: { subject?: string }[]; continuationToken?: string }>(
      "GET",
      `/mailboxes/${inbox.mailboxId}/threads?${query}`,
    );
    subjects.push(...(page.items ?? []).map(({ subject }) => subject ?? ""));
    token = page.continuationToken;
  } while (token !== undefined);
  return subjects.sort();
};

interface Import {
  readonly accountId: string;
  readonly onServer: string[];
}

const startImport = async (json: Json, name: string, count: number): Promise<Import> => {
  const { accountId, imapUser } = await connectImapAccount(json, undefined, (user) =>
    appendMessages(
      user,
      Array.from({ length: count }, (_, index) => ({
        subject: `${name} message ${String(index).padStart(4, "0")}`,
        body: `Seeded message ${index} for the release in the middle of an import.`,
      })),
    ),
  );
  const onServer = (await listServerSubjects(imapUser)).sort();
  expect(onServer).toHaveLength(count);
  return { accountId, onServer };
};

const everyMailOnce = async (json: Json, { accountId, onServer }: Import): Promise<void> => {
  const count = onServer.length;
  await waitFor(
    async () => storedIn(accountId),
    ({ mails }) => mails >= count,
    { timeoutMs: 300_000, what: `all ${count} mails` },
  );
  await new Promise((settle) => setTimeout(settle, QUEUE_SETTLE_MS));
  expect(await subjectsIn(json, accountId)).toEqual(onServer);
  expect(storedIn(accountId)).toMatchObject({ mails: count, uids: count });
};

const everyBody = ({ accountId, onServer }: Import, timeoutMs: number): Promise<Stored> =>
  waitFor(
    async () => storedIn(accountId),
    ({ bodies }) => bodies === onServer.length,
    { timeoutMs, what: `all ${onServer.length} bodies` },
  );

// Nothing asks for a sync once an import runs: the queues alone carry it on.
test.describe("a release stops the mail jobs in the middle of a first import", () => {
  const identity = mintIdentity("release");
  const json = tenantJson(identity);

  test.beforeAll(async () => {
    await keepingQueues();
  });
  test.afterAll(async () => {
    await eraseTenant(json, identity);
    await restart();
  });

  test("twice, and every mail is there once with its body", async () => {
    test.setTimeout(900_000);
    const startedAt = Date.now();
    const imported = await startImport(json, "Release", 600);
    const { accountId } = imported;

    const atFirst = await importUntil(accountId, PROGRESS);
    const firstDoneAt = await keepingQueues();
    await waitFor(
      async () => queueConsumesOf(identity, firstDoneAt),
      (jobs) => jobs.some(({ type, outcome }) => type === "SYNC_MESSAGES" && outcome === "Acked"),
      { timeoutMs: 120_000, what: "the new release to finish a folder job" },
    );
    const atSecond = await importUntil(accountId, progressOf(storedIn(accountId)) + PROGRESS);
    await keepingQueues();
    console.log(`release-mail-jobs: ${JSON.stringify({ atFirst, atSecond })}`);

    await everyMailOnce(json, imported);
    await everyBody(imported, 240_000);
    expect(deadLettersOf(identity)).toEqual([]);

    // A job in the tenant object would make no calls to it. A job that a restart cut off counts none
    // either, so only finished ones tell.
    const jobs = queueConsumesOf(identity, startedAt).filter(
      ({ family, outcome }) => family !== "fanout" && outcome === "Acked",
    );
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs.every(({ mailCalls }) => mailCalls > 0)).toBe(true);
  });
});

// The worst moment for a release: a folder job has saved its mail and hands over the
// jobs that fetch the bodies. The body queue goes silent, so the job stops right there.
test.describe
  .serial("a release stops a folder job as it queues its bodies", () => {
    const identity = mintIdentity("release-at-bodies");
    const json = tenantJson(identity);
    let imported: Import;

    test.beforeAll(async () => {
      await keepingQueues({ silentQueue: "reader-cloudflare-body" });
    });
    test.afterAll(async () => {
      await eraseTenant(json, identity);
      await restart();
    });

    test("every mail is there once", async () => {
      test.setTimeout(480_000);
      imported = await startImport(json, "Bodies", 200);
      await waitFor(
        async () => logged("reader-cloudflare-body does not answer"),
        (silent) => silent,
        { timeoutMs: 120_000, what: "a folder job to queue its bodies" },
      );
      // The job neither ends nor fails: the release is what stops it.
      expect(queueConsumesOf(identity, 0).filter(({ outcome }) => outcome !== "Acked")).toEqual([]);
      await keepingQueues();
      await everyMailOnce(json, imported);
      expect(deadLettersOf(identity)).toEqual([]);
      console.log(
        `release-mail-jobs: cut at the bodies, ${JSON.stringify(storedIn(imported.accountId))}`,
      );
    });

    // Reader queues the bodies before it moves the folder's position, so the job that
    // runs again queues them again.
    test("every mail has its body", async () => {
      test.setTimeout(300_000);
      await everyBody(imported, 240_000);
    });
  });

const SEND_QUEUE = "reader-cloudflare-smtp";

// The deploy of a release with another mail contract, on the queues and the Workers of this run.
const release = (): Promise<void> => {
  const queues = async (path: string): Promise<string[]> =>
    (await fetch(`${harness}/queues/${path}`)).json();
  const app = { name: "AppWorker", config: "app", consumes: [SEND_QUEUE] };
  const sync = { name: "SyncWorker", config: "sync", consumes: ["reader-cloudflare-sync"] };
  return releaseWorkers({
    queues: ["reader-cloudflare-sync", SEND_QUEUE],
    sendQueue: SEND_QUEUE,
    app,
    sync,
    jobs: { name: "JobsWorker", config: "jobs", consumes: [] },
    run: async ([command, action, queue]: string[]) => {
      if (command === "deploy") await keepingQueues();
      if (action === "pause-delivery") await queues(`pause?queue=${queue}`);
      if (action === "resume-delivery") await queues(`resume?queue=${queue}`);
    },
    output: (args: string[]) =>
      JSON.stringify([{ script: (args.includes(SEND_QUEUE) ? app : sync).name }]),
    queueState: async (queue: string) => ({
      paused: (await queues("paused")).includes(queue),
      backlog: backlogOf(queue),
    }),
    wait,
    migrate: () => undefined,
    awaitRelease: () => undefined,
    sameContract: () => false,
  });
};

// The mail server has the mail, and the job that sent it has not heard so yet. A reset at
// that moment would leave the mail at "May have been sent".
test.describe("a release with another mail contract while the mail server answers a send", () => {
  test.afterAll(async () => {
    await restart();
  });

  test("waits for the answer, and the mail goes out once", async () => {
    test.setTimeout(300_000);
    await keepingQueues();
    const identity = mintIdentity("release-send");
    const json = tenantJson(identity);
    const { accountId } = await connectSendingAccount(json, proxied);
    const subject = `Sent during a release ${Date.now()}`;
    await proxy("POST", `/hold?${new URLSearchParams({ on: subject })}`);
    const { outboxMessageId } = await json<{ outboxMessageId: string }>("POST", "/outbox", {
      accountId,
      toAddresses: ["recipient@remit.test"],
      subject,
      textBody: "The server takes this message and its answer comes late.",
      sendImmediately: true,
    });
    await waitFor(
      () => countAcceptedMessages(subject),
      (copies) => copies === 1,
      { timeoutMs: 60_000, what: "the mail server to take the mail" },
    );
    expect((await proxy("GET", "/state")).held).toBe(true);

    let released = false;
    const deploy = release().then(() => {
      released = true;
    });
    await wait(QUEUE_SETTLE_MS);
    expect(released).toBe(false);
    expect((await proxy("GET", "/state")).held).toBe(true);
    expect((await outcomeOf(identity, outboxMessageId)).status).toBe("sending");

    await proxy("POST", "/release");
    await deploy;
    await waitFor(
      () => outcomeOf(identity, outboxMessageId),
      ({ status }) => !IN_FLIGHT.has(status),
      { timeoutMs: 120_000, what: "the outbox row to settle" },
    );
    await wait(QUEUE_SETTLE_MS);
    expect(await countAcceptedMessages(subject)).toBe(1);
    expect((await outcomeOf(identity, outboxMessageId)).status).toBe("filed");
    expect(deadLettersOf(identity)).toEqual([]);
    await eraseTenant(json, identity);
  });
});
