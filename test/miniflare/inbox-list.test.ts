import type { MailboxListResponse, ThreadMessageListResponse } from "@remit/api-openapi-types";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import type { QueueEnvelope } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";

const OLDER = new Date("2024-12-07T10:00:00Z");

/** Someone whose folders are read once, with what the app lists in each of them. */
const personWithMail = async (tenantId: string, server: FakeImapServer) => {
  const person = await personOn(tenantId, server);
  const { accountId, api, deliver, jobs } = person;
  const runAll = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) expect(await deliver(job)).toBe("Acked");
  };
  const sync = () => api("POST", `/accounts/${accountId}/sync`);
  await sync();
  await runAll();
  const folders = await api("GET", `/accounts/${accountId}/mailboxes`);
  const { items } = await folders.json<MailboxListResponse>();
  const folderId = (path: string) => items.find(({ fullPath }) => fullPath === path)?.mailboxId;
  const listed = async (path: string) => {
    const answer = await api("GET", `/mailboxes/${folderId(path)}/threads`);
    return (await answer.json<ThreadMessageListResponse>()).items;
  };
  const subjectsIn = async (path: string) =>
    (await listed(path)).map(({ subject }) => subject).sort();
  return { ...person, runAll, sync, folderId, listed, subjectsIn };
};

const serverWith = (...folders: string[]) => {
  const server = new FakeImapServer();
  for (const folder of folders) server.addFolder(folder);
  const mail = (Subject: string, internalDate = new Date()) =>
    server.deliver(
      "INBOX",
      eml({ Subject, From: "friend@remit.test", "Message-ID": `<${Subject}@remit.test>` }),
      { internalDate },
    );
  return { server, mail };
};

it("takes older mail out of the list once the account has a limit, and tells the mail server nothing", async () => {
  const { server, mail } = serverWith("INBOX");
  mail("older", OLDER);
  const starredUid = mail("starred", OLDER);
  mail("newer");
  const { accountId, api, deliver, jobs, listed, runAll, subjectsIn, sync } = await personWithMail(
    "let-go",
    server,
  );
  await sync();
  await runAll();
  expect(await subjectsIn("INBOX")).toEqual(["newer", "older", "starred"]);

  const starred = (await listed("INBOX")).find(({ subject }) => subject === "starred");
  await api("PATCH", `/messages/${starred?.messageId}/flags`, { isStarred: true });
  const [star] = jobs.splice(0) as [QueueEnvelope];
  server.log.length = 0;
  await api("PATCH", `/accounts/${accountId}`, { syncFrom: "2025-06-01T00:00:00+02:00" });
  await runAll();

  expect(await subjectsIn("INBOX")).toEqual(["newer", "starred"]);
  expect(server.uids("INBOX")).toHaveLength(3);
  const changes = /^(STORE|MOVE|EXPUNGE|CREATE|RENAME|DELETE|APPEND)/;
  expect(server.log.filter((command) => changes.test(command))).toEqual([]);

  expect(await deliver(star)).toBe("Acked");
  expect(server.flagsOf("INBOX", starredUid)).toContain("\\Flagged");
});

it("files a new mail in the round that lists it", async () => {
  const { server, mail } = serverWith("INBOX", "Travel");
  const person = await personWithMail("filed-at-once", server);
  const { accountId, api, deliver, folderId, jobOf, jobs, subjectsIn, sync, runAll } = person;
  const filter = await api("POST", `/accounts/${accountId}/filters`, {
    name: "Friend",
    scope: "Standing",
    matchOperator: "And",
    actionLabelId: "None",
    actionMailboxId: folderId("Travel"),
    literalClauses: [{ field: "From", value: "friend@remit.test" }],
  });
  expect(filter.ok).toBe(true);
  jobs.length = 0;
  mail("trip");

  await sync();
  expect(await deliver(jobOf("SYNC_MAILBOXES"))).toBe("Acked");
  expect(await deliver(jobOf("SYNC_MESSAGES"))).toBe("Acked");

  expect(await subjectsIn("INBOX")).toEqual([]);
  expect(await subjectsIn("Travel")).toEqual(["trip"]);

  await runAll();
  expect(server.uids("INBOX")).toEqual([]);
  expect(server.uids("Travel")).toHaveLength(1);
  expect(await subjectsIn("Travel")).toEqual(["trip"]);
});
