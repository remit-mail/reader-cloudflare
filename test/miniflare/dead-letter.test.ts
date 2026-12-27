import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { envelopeOf, type ReaderEvent } from "../../src/queue/routing";
import { accountIn, storesOf } from "../fixtures/tenant-mail";

const toSync = vi.fn();
const env = { ...testEnv, SYNC: { send: toSync } } as unknown as Env;

const ACCOUNT = "account";

beforeAll(async () => {
  await runInDurableObject(
    env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(ACCOUNT)),
    (object: TenantMail) => accountIn(storesOf(object).mail, "config", ACCOUNT),
  );
});

const create = (mailboxId: string): ReaderEvent => ({
  type: "MAILBOX_CREATE",
  eventId: "event",
  timestamp: 0,
  accountId: ACCOUNT,
  mailboxId,
  path: "Projects",
});

const bodySync: ReaderEvent = {
  type: "SYNC_MESSAGE_BODY",
  eventId: "event",
  timestamp: 0,
  accountId: ACCOUNT,
  mailboxId: "mailbox",
  messageIds: [],
};

const tenant = (tenantId: string) => {
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));
  const inObject = <T>(
    run: (mailbox: TenantRepositories["mailbox"], sql: SqlStorage) => Promise<T>,
  ): Promise<T> =>
    runInDurableObject(stub, (object: TenantMail, { storage }) =>
      run((object as unknown as { mail: TenantRepositories }).mail.mailbox, storage.sql),
    );

  return {
    inObject,
    pendingFolder: (fullPath: string) =>
      inObject(async (mailbox) => {
        const created = await mailbox.create({
          accountId: ACCOUNT,
          namespacePrefix: "",
          hierarchyDelimiter: "/",
          fullPath,
          uidValidity: 0,
          uidNext: 1,
          highestModseq: "0",
          messageCount: 0,
          unseenCount: 0,
          deletedCount: 0,
          totalSize: 0,
          lastSyncUid: 0,
          highWaterMarkUid: 0,
          lastMessageSyncAt: 0,
          statusRefused: false,
          syncStatus: MailboxSyncStatus.pending,
        });
        if (created.outcome !== "Created") throw new Error(`${fullPath} already exists`);
        return created.mailbox.mailboxId;
      }),
    folders: () =>
      inObject(async (_, sql) =>
        sql
          .exec(
            "SELECT mailbox_id AS id, sync_status AS state, pending_path AS target, sync_failure_reason AS reason FROM mailbox",
          )
          .toArray(),
      ),
    deadLetter: async (event: ReaderEvent, attempts: number) => {
      const batch = createMessageBatch("test-dlq", [
        {
          id: `${tenantId}-${event.type}`,
          timestamp: new Date(),
          attempts,
          body: envelopeOf({ tenantId, correlationId: "dead-letter" }, event),
        },
      ]);
      const [message] = batch.messages;
      if (message === undefined) throw new Error("the batch is empty");
      // The queue result of the test pool leaves the delay out.
      const retry = vi.spyOn(message, "retry");
      await worker.queue(batch, env);
      const { explicitAcks } = await getQueueResult(batch, createExecutionContext());
      return { acked: explicitAcks.length === 1, retries: retry.mock.calls };
    },
  };
};

const ACKED = { acked: true, retries: [] };

const retriedAfter = (delaySeconds: number) => ({ acked: false, retries: [[{ delaySeconds }]] });

it("fails a folder whose create died, and keeps the dead letter until that is written", async () => {
  const mail = tenant("dead-create");
  const id = await mail.pendingFolder("Projects");
  const pending = { id, state: "pending", target: null, reason: "" };
  await mail.inObject(async (_, sql) =>
    sql.exec(
      "CREATE TRIGGER no_writes BEFORE UPDATE ON mailbox BEGIN SELECT RAISE(ABORT, 'no writes'); END",
    ),
  );

  expect(await mail.deadLetter(create(id), 1)).toEqual(retriedAfter(10));
  expect(await mail.folders()).toEqual([pending]);

  await mail.inObject(async (_, sql) => sql.exec("DROP TRIGGER no_writes"));
  expect(await mail.deadLetter(create(id), 2)).toEqual(ACKED);
  expect(await mail.folders()).toEqual([
    { ...pending, state: "failed", reason: expect.stringMatching(/./) },
  ]);
});

it("settles the folder and waits before the next try while no dead letter can be parked", async () => {
  const mail = tenant("unparked");
  const id = await mail.pendingFolder("Projects");
  await env.DB.exec(
    "CREATE TRIGGER no_parking BEFORE INSERT ON dead_letter BEGIN SELECT RAISE(ABORT, 'no parking'); END",
  );
  onTestFinished(async () => void (await env.DB.exec("DROP TRIGGER no_parking")));

  expect(await mail.deadLetter(create(id), 1)).toEqual(retriedAfter(10));
  expect(await mail.deadLetter(bodySync, 3)).toEqual(retriedAfter(1000));
  expect(await mail.folders()).toMatchObject([{ id, state: "failed" }]);
});

it.each<[string, (mailbox: TenantRepositories["mailbox"], id: string) => Promise<unknown>]>([
  [
    "settled",
    (mailbox, id) =>
      mailbox.transition(ACCOUNT, id, {
        from: [MailboxSyncStatus.pending],
        to: MailboxSyncStatus.synced,
      }),
  ],
  [
    "being renamed",
    (mailbox, id) =>
      mailbox.transition(ACCOUNT, id, {
        from: [MailboxSyncStatus.pending],
        to: MailboxSyncStatus.pending,
        set: { pendingPath: "Plans" },
      }),
  ],
])("leaves a folder alone that is %s", async (state, change) => {
  const mail = tenant(state);
  const id = await mail.pendingFolder("Projects");
  await mail.inObject((mailbox) => change(mailbox, id));
  const before = await mail.folders();

  expect(await mail.deadLetter(create(id), 1)).toEqual(ACKED);

  expect(await mail.folders()).toEqual(before);
});

const rename = (mailboxId: string, timestamp: number): ReaderEvent => ({
  type: "MAILBOX_RENAME",
  eventId: "event",
  timestamp,
  accountId: ACCOUNT,
  mailboxId,
  oldPath: "Projects",
  newPath: "Plans",
});

const remove = (mailboxId: string, timestamp: number): ReaderEvent => ({
  type: "MAILBOX_DELETE",
  eventId: "event",
  timestamp,
  accountId: ACCOUNT,
  mailboxId,
  path: "Projects",
});

it.each([
  { change: "rename", event: rename, state: MailboxSyncStatus.pending, target: "Plans" },
  { change: "delete", event: remove, state: MailboxSyncStatus.deleting, target: null },
])(
  "fails a folder whose $change died, unless a later one waits, and syncs the folders",
  async ({ change, event, state, target }) => {
    const mail = tenant(`dead-${change}`);
    const id = await mail.pendingFolder("Projects");
    const record = (from: MailboxSyncStatus) =>
      mail.inObject(async (mailbox) => {
        const waiting = await mailbox.transition(ACCOUNT, id, {
          from: [from],
          to: state,
          ...(target && { set: { pendingPath: target } }),
        });
        if (waiting === null) throw new Error("the change was not recorded");
        return waiting.updatedAt;
      });
    const queue = vi.spyOn(env.SYNC, "send").mockResolvedValue(undefined as never);
    onTestFinished(() => queue.mockRestore());

    const first = await record(MailboxSyncStatus.pending);
    await mail.inObject(async (_, sql) =>
      sql.exec(
        "CREATE TRIGGER no_writes BEFORE UPDATE ON mailbox BEGIN SELECT RAISE(ABORT, 'no writes'); END",
      ),
    );
    expect(await mail.deadLetter(event(id, first), 1)).toEqual(retriedAfter(10));
    expect(toSync).not.toHaveBeenCalled();
    await mail.inObject(async (_, sql) => sql.exec("DROP TRIGGER no_writes"));

    expect(await mail.deadLetter(event(id, first), 2)).toEqual(ACKED);
    expect(await mail.folders()).toEqual([
      { id, state: "failed", target, reason: expect.stringMatching(/./) },
    ]);
    expect(toSync.mock.calls).toMatchObject([
      [{ tenantId: `dead-${change}`, event: { type: "SYNC_MAILBOXES", accountId: ACCOUNT } }],
    ]);

    await record(MailboxSyncStatus.failed);
    expect(await mail.deadLetter(event(id, first), 1)).toEqual(ACKED);
    expect(await mail.folders()).toMatchObject([{ id, state, target }]);
  },
);

it("leaves a folder alone that a later request created again at the same path", async () => {
  const mail = tenant("created-again");
  const first = await mail.pendingFolder("Projects");
  await mail.inObject((mailbox) => mailbox.delete(ACCOUNT, first));
  const second = await mail.pendingFolder("Projects");

  expect(await mail.deadLetter(create(first), 1)).toEqual(ACKED);

  expect(await mail.folders()).toMatchObject([{ id: second, state: "pending" }]);
});
