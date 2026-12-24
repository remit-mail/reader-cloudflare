import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { composeSqliteRepositories, messageObjectsInMemory } from "@remit/drizzle-service";
import type { ProcessContext } from "@remit/imap-worker/process";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { buildOutboxAttachmentKey, buildOutboxAttachmentPrefix } from "@remit/storage-service";
import { expect, it, vi } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { mailContract } from "../../src/commit";
import { openAppStore } from "../../src/db/client";
import type { SyncEnv } from "../../src/env";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import { restoreMail } from "../../src/mail-restore";
import { envelopeOf } from "../../src/queue/routing";
import { type MailCall, mailCaller } from "../../src/sync/mail-call";
import { openMailStore } from "../../src/sync/mail-store";
import type { TenantSync } from "../../src/sync/tenant-sync";
import { personWith } from "../fixtures/person";
import { remember } from "../fixtures/point-in-time";
import { accountIn, folderIn, syncFolder } from "../fixtures/tenant-mail";

const env = testEnv as unknown as SyncEnv & Cloudflare.Env;

const SUBJECTS = ["one", "two", "three"];

const putBack = async (tenantId: string, point: string): Promise<void> => {
  expect(await restoreMail(env, tenantId, point)).toMatchObject({ ok: true });
};

/** Someone with three mails in a folder that was never synced, at the moment they go back to. */
const personAt = async (tenantId: string) => {
  const { accountConfigId, inObject } = await personWith(tenantId);
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  for (const Subject of SUBJECTS) {
    server.deliver("INBOX", eml({ Subject, "Message-ID": `<${Subject}@remit.test>` }));
  }
  const { accountId, inbox, point } = await inObject(async ({ mail }, state) => {
    const accountId = await accountIn(mail, accountConfigId);
    const inbox = await folderIn(mail, accountId, "INBOX");
    return { accountId, inbox, point: remember(state) };
  });

  // The folder job of a new sync object, with something to do before each of its calls.
  const syncOnce = async (before: (made: number) => Promise<void> = async () => {}) => {
    const stop = vi.fn();
    const { call } = mailCaller({
      storage: { get: async () => undefined },
      stub: () => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)),
      tenantId,
      contract: mailContract,
      stop,
    });
    let made = 0;
    const counted: MailCall = async (units) => {
      made += 1;
      await before(made);
      return call(units);
    };
    const store = openMailStore(counted, CLOUDFLARE_SQLITE_LIMITS);
    const { storage } = messageObjectsInMemory();
    const mail = composeSqliteRepositories(
      { app: openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS), mail: store, search: store },
      { storage },
    ) as TenantRepositories;
    await call([]);
    const outcome = await syncFolder(
      { mail, storage },
      server,
      inbox,
      accountId,
      accountConfigId,
    ).then(
      () => "Finished",
      () => "Failed",
    );
    return { made, outcome, stopped: stop.mock.calls.length > 0 };
  };

  const mailsStored = () =>
    inObject((_, { storage }) =>
      Number(storage.sql.exec("SELECT count(*) AS n FROM message").one().n),
    );

  return { point, syncOnce, mailsStored };
};

it("skips no mail, whenever the mail is put back during a folder job", async () => {
  const undisturbed = await personAt("folder-job");
  const { made } = await undisturbed.syncOnce();
  expect(await undisturbed.mailsStored()).toBe(SUBJECTS.length);
  expect(made).toBeGreaterThan(3);

  for (let at = 1; at <= made; at += 1) {
    const tenantId = `folder-job-${at}`;
    const { point, syncOnce, mailsStored } = await personAt(tenantId);

    const cutOff = await syncOnce(async (call) => {
      if (call === at) await putBack(tenantId, point);
    });
    expect(cutOff, `restore before call ${at}`).toMatchObject({ stopped: true });
    expect(await mailsStored(), `restore before call ${at}`).toBe(0);

    await syncOnce();
    expect(await mailsStored(), `restore before call ${at}`).toBe(SUBJECTS.length);
  }
}, 60_000);

const syncObjectOf = (tenantId: string) => {
  const job = envelopeOf(
    { tenantId, correlationId: "test" },
    { type: "SYNC_MAILBOXES", eventId: "event", timestamp: 1, accountId: "no such account" },
  );
  // A stopped object breaks its stub, so each call takes a new one.
  const stub = () => env.TENANT_SYNC.get(env.TENANT_SYNC.idFromName(tenantId));
  return {
    run: () => stub().run("sync", job, 1, mailContract),
    inObject: <T>(work: (object: TenantSync) => T | Promise<T>) =>
      runInDurableObject(stub(), (object: TenantSync) => work(object)),
  };
};

it("stops the sync object of a person whose mail was put back, and the next one works", async () => {
  const { point } = await personAt("sync-object");
  const { run, inObject } = syncObjectOf("sync-object");
  const before = await run();
  expect(before.mailCalls).toBeGreaterThan(0);
  await inObject((object) => Object.assign(object, { marked: true }));

  await putBack("sync-object", point);

  const refused = await run().catch((error: unknown) => String(error));
  expect(refused).toContain("the mail database was put back");
  expect(await inObject((object) => "marked" in object)).toBe(false);
  expect(await run()).toMatchObject({ outcome: before.outcome, mailCalls: before.mailCalls });
});

// The job that files the copy of a sent mail deletes the files of its draft.
it("keeps the draft files an undo needs when the sync object files a sent mail", async () => {
  const { point } = await personAt("sent-files");
  const { run, inObject } = syncObjectOf("sent-files");
  const filesLeftOf = async (draft: string, meanwhile: () => Promise<void>): Promise<number> => {
    await env.MAIL.put(buildOutboxAttachmentKey("config", "account", draft, "file"), "a file");
    await meanwhile();
    await run();
    await inObject((object) => {
      const { composed } = object as unknown as { composed: { process: ProcessContext } };
      return composed.process.client.outboxAttachment.discardAll("config", "account", draft);
    });
    const prefix = buildOutboxAttachmentPrefix("config", "account", draft);
    return (await env.MAIL.list({ prefix })).objects.length;
  };

  expect(await filesLeftOf("before", async () => {})).toBe(0);
  const restored = async () => {
    await putBack("sent-files", point);
    await run().catch(() => {});
  };
  expect(await filesLeftOf("since", restored)).toBe(1);
});
