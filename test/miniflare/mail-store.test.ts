import { env } from "cloudflare:workers";
import { composeSqliteRepositories, messageObjectsInMemory } from "@remit/drizzle-service";
import { expect, it } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { commit } from "../../src/commit";
import { openAppStore } from "../../src/db/client";
import { mailCaller } from "../../src/sync/mail-call";
import { openMailStore } from "../../src/sync/mail-store";

const open = (tenant: string) => {
  const calls = { made: 0 };
  const call = mailCaller(
    { get: async () => undefined },
    () => {
      calls.made += 1;
      return env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenant));
    },
    commit,
  );
  const mail = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
  const app = openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS);
  const repositories = composeSqliteRepositories(
    { app, mail, search: mail },
    messageObjectsInMemory(),
  );
  return { calls, ...repositories };
};

const message = (messageId: string, uid: number) => ({
  messageId,
  mailboxId: "mailbox",
  uid,
  sequenceNumber: uid,
  rfc822Size: 1,
  internalDate: 1,
});

it("reads back JSON, boolean and empty columns", async () => {
  const { message: messages } = open("columns");
  const classifierScores = [{ label: "Newsletter" as const, confidence: 0.5, confident: true }];

  await messages.create({ ...message("a", 1), hasListUnsubscribe: true, classifierScores });

  const stored = await messages.get("a");
  expect(stored).toMatchObject({
    classifierScores,
    spamVerdict: { state: "NotChecked" },
    hasListUnsubscribe: true,
    movedByRemit: false,
  });
  expect(stored.providerSpam ?? null).toBeNull();
  expect(stored.bodyStorageKey ?? null).toBeNull();
});

it("leaves nothing behind when a batch fails", async () => {
  const { envelope } = open("batch");
  const reference = (referenceOrder: number, messageIdValue: string) => ({
    referenceType: "references" as const,
    referenceOrder,
    messageIdValue,
  });
  await envelope.createEnvelope({ envelopeId: "a", messageId: "a", dateValue: 1, dateRaw: "" });
  await envelope.replaceMessageReferences("a", [reference(0, "first")]);

  await expect(
    envelope.replaceMessageReferences("a", [reference(0, "second"), reference(0, "third")]),
  ).rejects.toThrow("UNIQUE constraint failed");

  const { messageReference } = await envelope.getMessageData("a");
  expect(messageReference.map((row) => row.messageIdValue)).toEqual(["first"]);
});

it("sends ten reads started together in one call", async () => {
  const { calls, message: messages } = open("reads");
  const ids = Array.from({ length: 10 }, (_, index) => `m${index}`);
  await Promise.all(ids.map((id, index) => messages.create(message(id, index + 1))));
  calls.made = 0;

  const read = await Promise.all(ids.map((id) => messages.get(id)));

  expect(read.map((row) => row.messageId)).toEqual(ids);
  expect(calls.made).toBe(1);
});
