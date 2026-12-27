import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { MessageItem } from "@remit/data-ports";
import { PATHLESS_MUTATION_EVENT_SCHEMA_VERSION } from "@remit/data-ports/mutation-events";
import { MessageMutation, MessageStatus } from "@remit/domain-enums";
import type { ProcessContext } from "@remit/imap-worker/process";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { mailContract } from "../../src/commit";
import { tenantSecrets } from "../../src/crypto/envelope";
import type { SyncEnv } from "../../src/env";
import { envelopeOf, FAMILY_OF, isJobFamily, type ReaderEvent } from "../../src/queue/routing";
import { nearTenantSync } from "../../src/stubs";
import type { TenantSync } from "../../src/sync/tenant-sync";
import { personWith } from "../fixtures/person";
import { accountIn, folderIn } from "../fixtures/tenant-mail";

const bound = testEnv as unknown as SyncEnv;
const env: SyncEnv = {
  ...bound,
  // The test binds the plain text that the Secrets Store holds elsewhere.
  MASTER_KEY: { get: async () => String(bound.MASTER_KEY) },
};

type Job<Event = ReaderEvent> = Event extends ReaderEvent
  ? Omit<Event, "eventId" | "timestamp">
  : never;

const mailOf = (Subject: string) => eml({ Subject, "Message-ID": `<${Subject}@remit.test>` });

/** Someone whose synced folder "INBOX" lost the mails "one" and "two" to another program. */
const personWithDepartedMail = async (tenantId: string) => {
  const { accountConfigId, inObject } = await personWith(tenantId);
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  server.addFolder("Trash");
  for (const subject of ["one", "two", "three"]) server.deliver("INBOX", mailOf(subject));
  const passwordHash = JSON.stringify(await tenantSecrets(env, tenantId).encrypt("secret"));
  const { accountId, inbox, trash } = await inObject(async ({ mail }) => {
    const accountId = await accountIn(mail, accountConfigId);
    await mail.account.update(accountId, { passwordHash });
    return {
      accountId,
      inbox: await folderIn(mail, accountId, "INBOX"),
      trash: await folderIn(mail, accountId, "Trash"),
    };
  });

  const queued: ReaderEvent[] = [];
  const queue = { send: async ({ event }: { event: ReaderEvent }) => void queued.push(event) };
  const run = (event: Job, attempt = 1) =>
    runInDurableObject(nearTenantSync(env, tenantId), async (object: TenantSync) => {
      const inside = object as unknown as {
        env: object;
        compose(tenantId: string): Promise<{ process: ProcessContext }>;
      };
      Object.assign(inside.env, { SYNC: queue, BODY_QUEUE: queue, MUTATION_QUEUE: queue });
      const { process } = await inside.compose(tenantId);
      Object.assign(process, {
        pool: {
          borrow: () => ({
            getConnection: async () => server.connection(),
            release: async () => {},
          }),
        },
      });
      const family = FAMILY_OF[event.type];
      if (!isJobFamily(family)) throw new Error(`${event.type} is no mail job`);
      const job = envelopeOf({ tenantId, correlationId: "test" }, {
        eventId: "event",
        timestamp: 1,
        ...event,
      } as ReaderEvent);
      return object.run(family, job, attempt, mailContract);
    });

  /** Runs what waits on the queues, oldest first, until nothing does. */
  const drain = async () => {
    for (let jobs = 0; queued.length > 0; jobs += 1) {
      expect(jobs).toBeLessThan(40);
      const event = queued.shift() as ReaderEvent;
      if (event.type !== "SYNC_MESSAGE_BODY")
        expect(await run(event)).toMatchObject({ outcome: "Acked" });
    }
  };
  const rowsIn = (mailboxId: string) =>
    inObject(({ mail }) => mail.message.listAllByMailbox(mailboxId));
  const rows = () => rowsIn(inbox);
  const folderJob = { type: "SYNC_MESSAGES", accountId, mailboxId: inbox } as const;
  expect(await run(folderJob)).toMatchObject({ outcome: "Acked" });
  const before = await rows();
  expect(before.map(({ uid }) => uid).sort()).toEqual([1, 2, 3]);
  server.expunge("INBOX", 1);
  server.expunge("INBOX", 2);
  queued.length = 0;

  return {
    accountId,
    accountConfigId,
    inbox,
    trash,
    server,
    folderJob,
    queued,
    run,
    drain,
    rows,
    rowsIn,
    inObject,
    departed: before.find(({ uid }) => uid === 1) as MessageItem,
  };
};

const uidsOf = (rows: readonly MessageItem[]) => rows.map(({ uid }) => uid).sort();

it("lists what the mail server lists: departed mail goes on the second round that misses it", async () => {
  const { server, folderJob, inbox, run, rows, queued } = await personWithDepartedMail("departed");
  const departed = (await rows()).filter(({ uid }) => uid !== 3).map((row) => row.messageId);
  server.deliver("INBOX", mailOf("four"));

  expect(await run(folderJob)).toMatchObject({ outcome: "Acked" });
  expect(uidsOf(await rows())).toEqual([1, 2, 3, 4]);
  const next = queued.find(({ type }) => type === "SYNC_MESSAGES") as ReaderEvent;
  expect(next).toMatchObject({ mailboxId: inbox, missed: expect.arrayContaining(departed) });

  // A queue can deliver a job twice.
  for (const attempt of [1, 2])
    expect(await run(next, attempt)).toMatchObject({ outcome: "Acked" });
  expect(uidsOf(await rows())).toEqual([3, 4]);
});

it("takes the row of a mail that moved along to its new folder", async () => {
  const { server, folderJob, trash, departed, run, drain, rows, rowsIn, queued } =
    await personWithDepartedMail("departed-moved");
  server.deliver("Trash", mailOf("one"));

  expect(await run(folderJob)).toMatchObject({ outcome: "Acked" });
  expect(await run({ ...folderJob, mailboxId: trash })).toMatchObject({ outcome: "Acked" });
  expect(queued).not.toEqual([]);
  await drain();

  expect(await rowsIn(trash)).toMatchObject([{ messageId: departed.messageId, uid: 1 }]);
  expect(uidsOf(await rows())).toEqual([3]);
});

it.each(["leaves a mail out", "breaks"])("removes nothing on a list that %s", async (answer) => {
  const { server, folderJob, run, rows } = await personWithDepartedMail(
    `departed-list-${answer.replaceAll(" ", "-")}`,
  );
  const before = await rows();
  const missed = before.map(({ messageId }) => messageId);
  if (answer === "breaks") server.failNext.SEARCH = new Error("Connection reset");
  else {
    const connection = server.connection.bind(server);
    server.connection = () => {
      const opened = connection();
      const search = opened.search.bind(opened);
      opened.search = async (criteria) => (await search(criteria)).slice(1);
      return opened;
    };
  }

  const { outcome } = await run({ ...folderJob, missed });

  expect(outcome).toBe(answer === "breaks" ? "Retried" : "Acked");
  expect(await rows()).toEqual(before);
});

it("ends the jobs that the release before left on a queue, and writes nothing", async () => {
  const { accountId, accountConfigId, inbox, departed, folderJob, run, rows, queued } =
    await personWithDepartedMail("departed-old-jobs");
  const before = await rows();
  const search = {
    type: "PLACEMENT_MOVE_PUSH",
    accountId,
    accountConfigId,
    messageId: departed.messageId,
    departedFrom: inbox,
  };
  const soughtBefore = before.map(({ messageId, uid }) => ({ messageId, uid }));

  for (const job of [search, { ...search, soughtBefore, isMoreLeft: true }])
    for (const attempt of [1, 2])
      expect(await run(job as Job, attempt)).toMatchObject({ outcome: "Acked" });
  expect(queued).toEqual([]);
  // An old second look names no missed mail, so this round is the first to miss any.
  expect(await run({ ...folderJob, isSecondLook: true } as Job)).toMatchObject({
    outcome: "Acked",
  });

  expect(await rows()).toEqual(before);
});

it("keeps the rows of a folder that has new numbers, and then follows it", async () => {
  const { server, folderJob, run, drain, rows, queued } =
    await personWithDepartedMail("new-numbers");
  const three = (await rows()).find(({ uid }) => uid === 3) as MessageItem;
  server.renumber("INBOX", 8);

  // The first round sees the new numbers, and the second gives them to the rows.
  for (const attempt of [1, 2, 3]) if ((await run(folderJob, attempt)).outcome === "Acked") break;
  queued.push(folderJob as unknown as ReaderEvent);
  await drain();

  expect(await rows()).toMatchObject([{ messageId: three.messageId, uid: 1 }]);
});

it("lets a mail go that a person deleted and that is gone", async () => {
  const { accountId, accountConfigId, inbox, trash, departed, run, drain, rows, rowsIn, inObject } =
    await personWithDepartedMail("departed-asked");
  const { messageId } = departed;
  await inObject(({ mail }) =>
    mail.message.transitionPlacement(
      messageId,
      { uid: 1 },
      {
        mailboxId: trash,
        status: MessageStatus.moving,
        originalMailboxId: inbox,
        originalUid: 1,
      },
    ),
  );
  const move = {
    type: "MESSAGE_DELETE",
    schemaVersion: PATHLESS_MUTATION_EVENT_SCHEMA_VERSION,
    accountId,
    messageId,
    mailboxId: inbox,
    destinationMailboxId: trash,
    uid: 1,
    uidValidity: 7,
    operation: "move_to_trash",
  } as unknown as Job;

  expect(await run(move)).toMatchObject({ outcome: "Acked" });
  expect((await rows()).find((row) => row.messageId === messageId)).toMatchObject({
    status: MessageStatus.active,
    abandonedMutation: MessageMutation.delete,
  });
  await drain();

  expect(uidsOf(await rows())).toEqual([3]);
  expect(await rowsIn(trash)).toEqual([]);
  // The app reads the list again.
  const settings = await inObject(({ mail }) =>
    mail.accountSetting.listByAccountConfig(accountConfigId),
  );
  expect(settings).toMatchObject([{ name: `LastChangeUndoneAt#${accountId}` }]);
});

it("removes a folder that another program deleted, with its mail", async () => {
  const { accountId, server, queued, drain, rowsIn, inObject } =
    await personWithDepartedMail("gone-folder");
  const syncFolders = async () => {
    queued.push({ type: "SYNC_MAILBOXES", accountId, explicitRequest: true } as ReaderEvent);
    await drain();
  };
  const plans = async () => {
    const folders = await inObject(({ mail }) => mail.mailbox.listAllByAccount(accountId));
    return folders.find(({ fullPath }) => fullPath === "Plans")?.mailboxId;
  };
  server.addFolder("Plans");
  for (const subject of ["four", "five"]) server.deliver("Plans", mailOf(subject));
  await syncFolders();
  const mailboxId = (await plans()) ?? "";
  expect(await rowsIn(mailboxId)).toHaveLength(2);
  server.removeFolder("Plans");

  for (let round = 0; round < 3; round += 1) await syncFolders();

  expect(await plans()).toBeUndefined();
  expect(await rowsIn(mailboxId)).toEqual([]);
});
