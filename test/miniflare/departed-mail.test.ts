import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { MessageItem } from "@remit/data-ports";
import { PATHLESS_MUTATION_EVENT_SCHEMA_VERSION } from "@remit/data-ports/mutation-events";
import { MessageMutation, MessageStatus, MessageSyncStatus } from "@remit/domain-enums";
import type { ProcessContext } from "@remit/imap-worker/process";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it, vi } from "vitest";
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

/** Someone whose synced folder lost the mails "one" and "two" to another program. */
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
  const rowsAsked: number[] = [];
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
      const { message } = process.client;
      const read = message.listByUids.bind(message);
      const spy = vi.spyOn(message, "listByUids").mockImplementation((mailboxId, uids) => {
        rowsAsked.push(...uids);
        return read(mailboxId, uids);
      });
      const family = FAMILY_OF[event.type];
      if (!isJobFamily(family)) throw new Error(`${event.type} is no mail job`);
      const job = envelopeOf({ tenantId, correlationId: "test" }, {
        ...event,
        eventId: "event",
        timestamp: 1,
      } as ReaderEvent);
      const report = await object.run(family, job, attempt, mailContract);
      spy.mockRestore();
      return report;
    });

  const rows = () => inObject(({ mail }) => mail.message.listAllByMailbox(inbox));
  const folderJob = { type: "SYNC_MESSAGES", accountId, mailboxId: inbox } as const;
  expect(await run(folderJob)).toMatchObject({ outcome: "Acked" });
  const before = await rows();
  expect(before.map(({ uid }) => uid).sort()).toEqual([1, 2, 3]);
  server.expunge("INBOX", 1);
  server.expunge("INBOX", 2);
  queued.length = 0;
  rowsAsked.length = 0;

  return {
    accountId,
    accountConfigId,
    inbox,
    trash,
    server,
    folderJob,
    queued,
    rowsAsked,
    run,
    rows,
    inObject,
    departed: before.find(({ uid }) => uid === 1) as MessageItem,
  };
};

it.each([
  { attempt: 1, isSecondLook: false },
  { attempt: 1, isSecondLook: true },
  { attempt: 2, isSecondLook: false },
  { attempt: 4, isSecondLook: true },
])(
  "ends a folder job on try $attempt, second look $isSecondLook, and looks for no departed mail",
  async ({ attempt, isSecondLook }) => {
    const { server, folderJob, run, rows, queued, rowsAsked, inObject, inbox } =
      await personWithDepartedMail(`departed-folder-${attempt}-${isSecondLook}`);
    server.deliver("INBOX", mailOf("four"));

    expect(await run({ ...folderJob, isSecondLook }, attempt)).toMatchObject({ outcome: "Acked" });

    expect((await rows()).map(({ uid }) => uid).sort()).toEqual([1, 2, 3, 4]);
    expect(rowsAsked).not.toContain(1);
    expect(rowsAsked).not.toContain(2);
    expect(queued.map(({ type }) => type)).toEqual(["SYNC_MESSAGE_BODY"]);
    const { initialSyncCompletedAt } = await inObject(async ({ mail }) =>
      mail.mailbox.get(folderJob.accountId, inbox),
    );
    expect(initialSyncCompletedAt).toBeGreaterThan(0);
  },
);

it("ends a search that already waits, on its first look and its second, and keeps every row", async () => {
  const { accountId, accountConfigId, inbox, departed, run, rows, queued, rowsAsked } =
    await personWithDepartedMail("departed-search");
  const search = {
    type: "PLACEMENT_MOVE_PUSH",
    accountId,
    accountConfigId,
    messageId: departed.messageId,
    departedFrom: inbox,
  } as const;
  const before = await rows();

  expect(await run(search)).toMatchObject({ outcome: "Acked" });
  expect(await run(search, 3)).toMatchObject({ outcome: "Acked" });
  // Reader always leaves a second look to the next try.
  expect(await run({ ...search, soughtBefore: [1, 2] })).toMatchObject({ outcome: "Retried" });
  expect(await run({ ...search, soughtBefore: [1, 2] }, 2)).toMatchObject({ outcome: "Acked" });

  expect(await rows()).toEqual(before);
  expect(queued).toEqual([]);
  expect(rowsAsked).toEqual([]);
});

it("gives back a mail that a person deleted and that is gone, and keeps its row", async () => {
  const { accountId, accountConfigId, inbox, trash, departed, run, rows, queued, inObject } =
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
  const searches = queued.filter(({ type }) => type === "PLACEMENT_MOVE_PUSH");
  expect(searches).toMatchObject([{ messageId, accountConfigId }]);
  for (const search of searches) expect(await run(search)).toMatchObject({ outcome: "Acked" });

  expect((await rows()).find((row) => row.messageId === messageId)).toMatchObject({
    uid: 1,
    status: MessageStatus.active,
    syncStatus: MessageSyncStatus.abandoned,
    abandonedMutation: MessageMutation.delete,
  });
});

it("ends the job for the text of departed mail on its last try, and keeps every row", async () => {
  const { accountId, accountConfigId, inbox, run, rows, queued } =
    await personWithDepartedMail("departed-text");
  const before = await rows();
  const text = {
    type: "SYNC_MESSAGE_BODY",
    accountId,
    mailboxId: inbox,
    messageIds: before.filter(({ uid }) => uid !== 3).map((row) => row.messageId),
  } as const;

  for (const attempt of [1, 2, 3])
    expect(await run(text, attempt)).toMatchObject({ outcome: "Retried" });
  expect(queued).toEqual([]);
  expect(await run(text, 4)).toMatchObject({ outcome: "Acked" });

  const search = { type: "PLACEMENT_MOVE_PUSH", accountId, accountConfigId, departedFrom: inbox };
  expect(queued).toMatchObject([search]);
  for (const event of [...queued]) expect(await run(event)).toMatchObject({ outcome: "Acked" });
  expect(queued).toHaveLength(1);
  expect(await rows()).toEqual(before);
});

it("ends the job for the star of a departed mail on its last try, and keeps the row and the star", async () => {
  const { accountId, accountConfigId, inbox, departed, server, run, rows, queued, inObject } =
    await personWithDepartedMail("departed-star");
  const { messageId } = departed;
  const star = { messageId, flagName: "\\Flagged" };
  await inObject(({ mail }) =>
    mail.flagPush.put({ ...star, accountId, accountConfigId, mailboxId: inbox, operation: "add" }),
  );
  const before = await rows();
  const push = { type: "FLAG_PUSH", accountId, accountConfigId, ...star } as const;
  server.failNext.STORE = new Error("Connection reset");

  expect(await run(push, 4)).toMatchObject({ outcome: "Acked" });

  expect(queued).toMatchObject([{ type: "PLACEMENT_MOVE_PUSH", messageId, departedFrom: inbox }]);
  for (const event of [...queued]) expect(await run(event)).toMatchObject({ outcome: "Acked" });
  expect(queued).toHaveLength(1);
  expect(await rows()).toEqual(before);
  expect(await inObject(({ mail }) => mail.flagPush.find(messageId, star.flagName))).toMatchObject({
    operation: "add",
  });
});
