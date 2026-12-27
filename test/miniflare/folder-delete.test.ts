import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { ProcessContext } from "@remit/imap-worker/process";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { tenantSecrets } from "../../src/crypto/envelope";
import type { SyncEnv } from "../../src/env";
import type { QueueEnvelope } from "../../src/queue/routing";
import { nearTenantSync } from "../../src/stubs";
import type { TenantSync } from "../../src/sync/tenant-sync";
import { personWith } from "../fixtures/person";
import { accountIn, folderIn, syncFolder } from "../fixtures/tenant-mail";

const env = testEnv as unknown as SyncEnv;
// The test binds the plain text that the Secrets Store holds elsewhere.
const secretEnv = { ...env, MASTER_KEY: { get: async () => String(env.MASTER_KEY) } };

/** Someone who deletes the folder "Plans" with the mails 1 and 2 for good, just before 3 arrives. */
const personWhoDeletes = async (tenantId: string) => {
  const { accountConfigId, api, deliver, inObject, jobs } = await personWith(tenantId);
  // The first request makes the person's own row, which the folders hang off.
  expect((await api("GET", "/config")).status).toBe(200);
  const passwordHash = JSON.stringify(await tenantSecrets(secretEnv, tenantId).encrypt("secret"));
  const server = new FakeImapServer();
  server.addFolder("Plans");
  const arrive = (subject: string) =>
    server.deliver("Plans", eml({ Subject: subject, "Message-ID": `<${subject}@remit.test>` }));
  arrive("one");
  arrive("two");
  const { accountId, mailboxId } = await inObject(async (stores) => {
    const { mail } = stores;
    const accountId = await accountIn(mail, accountConfigId);
    await mail.account.update(accountId, { passwordHash });
    const mailboxId = await folderIn(mail, accountId, "Plans");
    await syncFolder(stores, server, mailboxId, accountId, accountConfigId);
    return { accountId, mailboxId };
  });
  await runInDurableObject(nearTenantSync(env, tenantId), async (object: TenantSync) => {
    const { process } = await (
      object as unknown as { compose(tenantId: string): Promise<{ process: ProcessContext }> }
    ).compose(tenantId);
    Object.assign(process, {
      pool: {
        borrow: () => ({
          getConnection: async () => server.connection(),
          release: async () => {},
        }),
      },
    });
  });

  const path = `/accounts/${accountId}/mailboxes/${mailboxId}?permanent=true&confirmation=2`;
  expect((await api("DELETE", path)).status).toBe(204);
  arrive("three");
  return {
    job: jobs.find(({ event }) => event.type === "MAILBOX_DELETE") as QueueEnvelope,
    deliver,
    server,
    /** The state of the folder, and the mail that Remit lists in it. */
    folder: () =>
      inObject(async ({ mail }) => ({
        state: (await mail.mailbox.get(accountId, mailboxId)).syncStatus,
        uids: (await mail.message.listAllByMailbox(mailboxId)).map(({ uid }) => uid).sort(),
      })),
  };
};

it("keeps a folder with only the mail that arrived after its delete", async () => {
  const { job, deliver, server, folder } = await personWhoDeletes("folder-delete");

  // A queue can deliver a job twice.
  for (const attempt of [1, 2]) expect(await deliver(job, attempt)).toBe("Acked");

  expect(server.uids("Plans")).toEqual([3]);
  expect(await folder()).toEqual({ state: "synced", uids: [] });
});

it("takes no mail for a delete that the release before left on the queue", async () => {
  const { job, deliver, server, folder } = await personWhoDeletes("folder-delete-old-job");
  const { lastUid: _, ...event } = job.event as Extract<
    QueueEnvelope["event"],
    { type: "MAILBOX_DELETE" }
  >;
  const old = { ...event, requireEmpty: false } as QueueEnvelope["event"];

  expect(await deliver({ ...job, event: old })).toBe("Acked");

  expect(server.uids("Plans")).toEqual([1, 2, 3]);
  expect(await folder()).toEqual({ state: "failed", uids: [1, 2] });
});
