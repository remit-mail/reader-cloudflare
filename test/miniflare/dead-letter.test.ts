import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { MailboxSyncStatus } from "@remit/domain-enums";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { attemptsOn, envelopeOf } from "../../src/queue/routing";

const env = testEnv as unknown as Env;

const ACCOUNT = "account";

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
    deliver: async (queue: string, mailboxId: string, attempts: number, workerEnv = env) => {
      const batch = createMessageBatch(queue, [
        {
          id: `create-${mailboxId}`,
          timestamp: new Date(),
          attempts,
          body: envelopeOf(
            { tenantId, correlationId: "create" },
            {
              type: "MAILBOX_CREATE",
              eventId: "event",
              timestamp: 0,
              accountId: ACCOUNT,
              mailboxId,
              path: "Projects",
            },
          ),
        },
      ]);
      await worker.queue(batch, workerEnv);
      const { explicitAcks, retryMessages } = await getQueueResult(batch, createExecutionContext());
      return { acked: explicitAcks.length === 1, retried: retryMessages.length === 1 };
    },
  };
};

it("fails a folder whose create died, and keeps the dead letter until that is written", async () => {
  const mail = tenant("dead-create");
  const id = await mail.pendingFolder("Projects");
  const pending = { id, state: "pending", target: null, reason: "" };
  await mail.inObject(async (_, sql) =>
    sql.exec(
      "CREATE TRIGGER no_writes BEFORE UPDATE ON mailbox BEGIN SELECT RAISE(ABORT, 'no writes'); END",
    ),
  );

  expect(await mail.deliver("test-mutation", id, attemptsOn("mutation"))).toEqual({
    acked: false,
    retried: true,
  });
  expect(await mail.deliver("test-dlq", id, 1)).toEqual({
    acked: false,
    retried: true,
  });
  expect(await mail.folders()).toEqual([pending]);

  await mail.inObject(async (_, sql) => sql.exec("DROP TRIGGER no_writes"));
  expect(await mail.deliver("test-dlq", id, 2)).toEqual({ acked: true, retried: false });
  expect(await mail.folders()).toEqual([
    { ...pending, state: "failed", reason: expect.stringMatching(/./) },
  ]);
});

it("settles the folder while the dead letter cannot be parked", async () => {
  const mail = tenant("unparked");
  const id = await mail.pendingFolder("Projects");
  const withoutD1 = { ...env, DB: {} as D1Database };

  expect(await mail.deliver("test-dlq", id, 1, withoutD1)).toEqual({ acked: false, retried: true });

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
  ["gone", (mailbox, id) => mailbox.delete(ACCOUNT, id)],
])("leaves a folder alone that is %s", async (state, change) => {
  const mail = tenant(state);
  const id = await mail.pendingFolder("Projects");
  await mail.inObject((mailbox) => change(mailbox, id));
  const before = await mail.folders();

  expect(await mail.deliver("test-dlq", id, 1)).toEqual({ acked: true, retried: false });

  expect(await mail.folders()).toEqual(before);
});

it("leaves a folder alone that a later request created again at the same path", async () => {
  const mail = tenant("created-again");
  const first = await mail.pendingFolder("Projects");
  await mail.inObject((mailbox) => mailbox.delete(ACCOUNT, first));
  const second = await mail.pendingFolder("Projects");

  expect(await mail.deliver("test-dlq", first, 1)).toEqual({ acked: true, retried: false });

  expect(await mail.folders()).toMatchObject([{ id: second, state: "pending" }]);
});
