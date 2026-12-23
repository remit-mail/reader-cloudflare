import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { PassThrough, Readable } from "node:stream";
import type { StorageService } from "@remit/storage-service";
import { expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/access";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { seedAccount } from "../fixtures/tenant-account";

// archiver does not load in this pool. The archive here is its mails, one after the other.
vi.mock("archiver", () => ({
  ZipArchive: class extends PassThrough {
    append(entry: Readable) {
      entry.on("end", () => this.emit("entry")).pipe(this, { end: false });
    }
    finalize() {
      this.end();
    }
  },
}));

const ORIGIN = "http://localhost";
const { TENANT_MAIL, ...bindings } = testEnv as unknown as Env;

const env = {
  ...bindings,
  OPERATOR_EMAILS: "",
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

interface Copy {
  readonly mail: TenantRepositories;
  readonly accountConfigId: string;
  readonly requestId: string;
  /** One delivery of the job, which calls `meanwhile` before it reads the mail. */
  readonly deliver: (meanwhile?: () => Promise<void>) => ReturnType<TenantMail["consume"]>;
  readonly download: (key: string | undefined) => Promise<{ status: number; body: string }>;
}

/** A person with one mail, who asked for a copy of all mail. */
const withCopy = async (person: string, work: (copy: Copy) => Promise<void>): Promise<void> => {
  const reader = { ...env, ACCESS_DEV_IDENTITY: person };
  const verified = await verifyAccessIdentity(new Request(ORIGIN), reader);
  if (!verified.ok) throw new Error(verified.reason);
  const { tenantId, accountConfigId } = verified.identity;
  await runInDurableObject(TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)), async (object) => {
    const { mail, storage } = object as unknown as {
      mail: TenantRepositories;
      storage: StorageService;
    };
    const accountId = await seedAccount(mail, accountConfigId);
    const folder = await mail.mailbox.create({
      accountId,
      namespacePrefix: "",
      hierarchyDelimiter: "/",
      fullPath: "INBOX",
      uidValidity: 7,
      uidNext: 2,
      highestModseq: "0",
      messageCount: 1,
      unseenCount: 0,
      deletedCount: 0,
      totalSize: 0,
      lastSyncUid: 1,
      highWaterMarkUid: 1,
      lastMessageSyncAt: 0,
      statusRefused: false,
    });
    if (folder.outcome !== "Created") throw new Error("INBOX already exists");
    vi.spyOn(mail.message, "listAllByMailbox").mockResolvedValue([
      { messageId: "mail" } as Awaited<ReturnType<typeof mail.message.listAllByMailbox>>[number],
    ]);
    const { accountExportRequestId } = await mail.accountExportRequest.create({
      accountConfigId,
      userId: person,
      state: "Pending",
    });
    const read = vi.spyOn(storage, "retrieveMessageBodyStream");
    await work({
      mail,
      accountConfigId,
      requestId: accountExportRequestId,
      deliver: (meanwhile = async () => {}) => {
        read.mockImplementationOnce(async () => {
          await meanwhile();
          return Readable.from([Buffer.from("the mail")]);
        });
        return (object as TenantMail).consume(
          "fanout",
          {
            tenantId,
            correlationId: "export",
            event: { type: "AccountExport", accountConfigId, accountExportRequestId },
          },
          1,
        );
      },
      download: async (key) => {
        const response = await worker.fetch(new Request(`${ORIGIN}/${key}`), reader);
        return { status: response.status, body: await response.text() };
      },
    });
  });
};

it("keeps a finished copy when another delivery of its job breaks off", async () => {
  await withCopy("twice@remit.test", async ({ mail, requestId, deliver, download }) => {
    const finishedBy = () => mail.accountExportRequest.get(requestId);

    const slow = await deliver(async () => {
      expect(await deliver()).toMatchObject({ outcome: "Acked" });
      throw new Error("a mail cannot be read");
    });

    expect(slow).toMatchObject({ outcome: "Retried", error: "a mail cannot be read" });
    const { state, objectKey } = await finishedBy();
    expect(state).toBe("Ready");
    expect(await download(objectKey)).toEqual({ status: 200, body: "the mail" });

    expect(await deliver()).toMatchObject({ outcome: "Acked" });
    expect((await finishedBy()).objectKey).toBe(objectKey);
    expect(await download(objectKey)).toEqual({ status: 200, body: "the mail" });
  });
});

it("removes a copy that was finished while its account was erased", async () => {
  await withCopy("erased@remit.test", async ({ mail, accountConfigId, deliver }) => {
    expect(
      await deliver(async () => {
        await mail.accountConfig.update(accountConfigId, { deletedAt: Date.now() });
      }),
    ).toMatchObject({ outcome: "Acked" });
    const { objects } = await env.MAIL.list({ prefix: `exports/${accountConfigId}/` });
    expect(objects).toEqual([]);
  });
});
