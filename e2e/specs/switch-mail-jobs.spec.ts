import { expect, test } from "@playwright/test";
import { waitFor } from "../.reader/packages/e2e/src/api.js";
import { appendMessages, listServerSubjects } from "../.reader/packages/e2e/src/imap.js";
import { deadLettersOf, logged, mailStoreOf, queueConsumesOf, rowsIn } from "./local-store.js";
import { connectImapAccount, eraseTenant, type Json, mintIdentity, tenantJson } from "./tenant.js";

const PROGRESS = 100;
const QUEUE_SETTLE_MS = 8_000;

const requiredPort = (name: string): number => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set; run \`npm run e2e\``);
  return Number(value);
};

const harness = `http://127.0.0.1:${requiredPort("E2E_HARNESS_CONTROL_PORT")}`;

interface Restart {
  readonly askedAt: number;
  readonly doneAt: number;
}

// Every object stops, as on a release, and the messages stay in their queues.
const restart = async (query = ""): Promise<Restart> => {
  const askedAt = Date.now();
  const response = await fetch(`${harness}/wrangler/restart${query}`, { method: "POST" });
  if (!response.ok) throw new Error(`restart failed: ${response.status} ${await response.text()}`);
  return { askedAt, doneAt: Date.now() };
};

const switchTo = (
  mailJobs: "AppWorker" | "SyncWorker",
  faults: Record<string, string> = {},
): Promise<Restart> => restart(`?${new URLSearchParams({ mailJobs, ...faults })}`);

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
        body: `Seeded message ${index} for the switch in the middle of an import.`,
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
test.describe("the mail jobs change Workers in the middle of a first import", () => {
  const identity = mintIdentity("switch");
  const json = tenantJson(identity);

  test.beforeAll(async () => {
    await switchTo("SyncWorker");
  });
  test.afterAll(async () => {
    await eraseTenant(json, identity);
    await restart();
  });

  test("there and back, every mail is there once with its body", async () => {
    test.setTimeout(900_000);
    const startedAt = Date.now();
    const imported = await startImport(json, "Switch", 600);
    const { accountId } = imported;

    const atSwitch = await importUntil(accountId, PROGRESS);
    const away = await switchTo("AppWorker");
    await waitFor(
      async () => queueConsumesOf(identity, away.doneAt),
      (jobs) => jobs.some(({ type, outcome }) => type === "SYNC_MESSAGES" && outcome === "Acked"),
      { timeoutMs: 120_000, what: "the app Worker to finish a folder job" },
    );
    const atSwitchBack = await importUntil(accountId, progressOf(storedIn(accountId)) + PROGRESS);
    const back = await switchTo("SyncWorker");
    console.log(`switch-mail-jobs: ${JSON.stringify({ atSwitch, atSwitchBack })}`);

    await everyMailOnce(json, imported);
    await everyBody(imported, 240_000);
    expect(deadLettersOf(identity)).toEqual([]);

    const jobs = queueConsumesOf(identity, startedAt).filter(({ family }) => family !== "fanout");
    const inApp = jobs.filter(({ endedAt }) => endedAt > away.doneAt && endedAt < back.askedAt);
    const inSync = jobs.filter(({ endedAt }) => endedAt < away.askedAt || endedAt > back.doneAt);
    expect(inApp.every(({ mailCalls }) => mailCalls === 0)).toBe(true);
    expect(inSync.every(({ mailCalls }) => mailCalls > 0)).toBe(true);
  });
});

// The worst moment for a switch: a folder job has saved its mail and hands over the
// jobs that fetch the bodies. The body queue goes silent, so the job stops right there.
test.describe
  .serial("the mail jobs change Workers as a folder job queues its bodies", () => {
    const identity = mintIdentity("switch-at-bodies");
    const json = tenantJson(identity);
    let imported: Import;

    test.beforeAll(async () => {
      await switchTo("AppWorker", { silentQueue: "reader-cloudflare-body" });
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
      // The job neither ends nor fails: the switch is what stops it.
      expect(queueConsumesOf(identity, 0).filter(({ outcome }) => outcome !== "Acked")).toEqual([]);
      await switchTo("SyncWorker");
      await everyMailOnce(json, imported);
      expect(deadLettersOf(identity)).toEqual([]);
      console.log(
        `switch-mail-jobs: cut at the bodies, ${JSON.stringify(storedIn(imported.accountId))}`,
      );
    });

    // Reader moves the folder's position before it queues the bodies, so this loses
    // them until https://github.com/remit-mail/reader/issues/1737 is in the packages
    // here. The run turns red on the day it passes: then change this to a plain test.
    test.fail("every mail has its body (waits for reader#1737)", async () => {
      await everyBody(imported, 45_000);
    });
  });
