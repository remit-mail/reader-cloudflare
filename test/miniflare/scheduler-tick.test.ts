import { env as testEnv } from "cloudflare:workers";
import { buildOutboxAttachmentKey } from "@remit/storage-service";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { personWith } from "../fixtures/person";

const env = testEnv as unknown as Env;

/** Someone with a mailbox, and a draft whose file is stored beside one that belongs to no draft. */
const writer = async (tenantId: string) => {
  const person = await personWith(tenantId);
  const { accountConfigId, jobs } = person;
  const post = async <T>(path: string, body?: object): Promise<T> => {
    const response = await person.api("POST", path, body);
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
    return response.json();
  };

  const { accountId } = await post<{ accountId: string }>("/accounts", {
    email: `${tenantId}@remit.test`,
    username: tenantId,
    password: "password",
    imapHost: "127.0.0.1",
    imapPort: 1,
    imapTls: false,
    imapStartTls: false,
  });
  const { outboxMessageId } = await post<{ outboxMessageId: string }>("/outbox", {
    accountId,
    toAddresses: ["recipient@remit.test"],
    subject: "Draft",
    sendImmediately: false,
  });
  const attachments = `/outbox/${outboxMessageId}/attachments`;
  const { outboxAttachmentId } = await post<{ outboxAttachmentId: string }>(attachments, {
    filename: "a.txt",
    contentType: "text/plain",
    sizeBytes: 4,
  });
  const keyOf = (attachmentId: string) =>
    buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, attachmentId);
  const file = keyOf(outboxAttachmentId);
  const abandoned = keyOf(crypto.randomUUID());
  for (const key of [file, abandoned]) await env.MAIL.put(key, "file");
  await post(`${attachments}/${outboxAttachmentId}/complete`);
  jobs.length = 0;

  return {
    accountId,
    file,
    abandoned,
    tick: person.tick,
    syncedAt: (lastSyncAt: number) =>
      person.inObject(({ mail }) => mail.account.update(accountId, { lastSyncAt })),
    stored: async () => {
      const { objects } = await env.MAIL.list({ prefix: `accounts/${accountConfigId}/` });
      return objects.map(({ key }) => key).sort();
    },
    synced: () => jobs.map(({ event }) => "accountId" in event && event.accountId),
  };
};

describe.each(["AppWorker", "JobsWorker"] as const)("a tick of the timer of the %s", (tickedBy) => {
  it("syncs and clears up for one person only, and leaves the draft files of another", async () => {
    const first = await writer(`first-${tickedBy}`);
    const second = await writer(`second-${tickedBy}`);

    expect(await second.tick(tickedBy)).toMatchObject({ sweepFailed: 0, lostChangesFailed: 0 });

    expect(await first.stored()).toEqual([first.file, first.abandoned].sort());
    expect(await second.stored()).toEqual([second.file]);
    expect(second.synced()).toEqual([second.accountId]);

    await first.tick(tickedBy);

    expect(await first.stored()).toEqual([first.file]);
    expect(first.synced()).toEqual([first.accountId]);
  });

  it("syncs an account again 15 minutes after its last sync, and not before", async () => {
    const { accountId, syncedAt, synced, tick } = await writer(`away-${tickedBy}`);
    const lastSyncAt = Date.now();
    const due = lastSyncAt + 15 * 60 * 1000;
    await syncedAt(lastSyncAt);

    await tick(tickedBy, due - 1);
    expect(synced()).toEqual([]);

    await tick(tickedBy, due);
    expect(synced()).toEqual([accountId]);
  });
});
