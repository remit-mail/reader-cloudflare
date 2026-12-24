import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { waitFor } from "../.reader/packages/e2e/src/api.js";
import {
  listServerSubjects,
  type MimeShape,
  readMimeShape,
  readMimeShapeOfRaw,
  waitForServerMailbox,
} from "../.reader/packages/e2e/src/imap.js";
import {
  countAcceptedMessages,
  readAcceptedEnvelope,
  waitForAcceptedMessage,
} from "../.reader/packages/e2e/src/smtp-sink.js";
import {
  baseUrl,
  connectSendingAccount,
  eraseTenant,
  mintIdentity,
  tenantJson,
  tenantRequest,
} from "./tenant";

const QUIET_WINDOW_MS = 15_000;
const RECIPIENT = "recipient@remit.test";

const FILES = [
  { filename: "large.txt", content: "0123456789abcde\n".repeat(1.5 * 1024 * 1024) },
  { filename: "small.csv", content: "q1,q2\n1,2\n" },
];

const sha256 = (content: string): string => createHash("sha256").update(content).digest("hex");

// A failed comparison prints both sides, so it compares hashes and not 24 MB of text.
const filesIn = (shape: MimeShape | null) =>
  (shape?.parts ?? [])
    .filter((part) => part.filename !== null)
    .map(({ filename, content }) => ({ filename, sha256: sha256(content) }));

const SENT_FILES = FILES.map(({ filename, content }) => ({ filename, sha256: sha256(content) }));

interface Draft {
  readonly outboxMessageId: string;
  readonly attachments: readonly { readonly filename: string; readonly contentUrl: string }[];
}

test.describe("From changes on a saved draft", () => {
  const identity = mintIdentity("from-change");
  const json = tenantJson(identity);
  const request = tenantRequest(identity);

  const fetchAs = (url: string, init: RequestInit = {}): Promise<Response> =>
    fetch(new URL(url, baseUrl()), {
      ...init,
      headers: { "x-dev-identity": identity, origin: baseUrl() },
    });

  const attach = async (outboxMessageId: string, { filename, content }: (typeof FILES)[number]) => {
    const { outboxAttachmentId, uploadUrl } = await json<{
      outboxAttachmentId: string;
      uploadUrl: string;
    }>("POST", `/outbox/${outboxMessageId}/attachments`, {
      filename,
      contentType: "text/plain",
      sizeBytes: content.length,
    });
    const uploaded = await fetchAs(uploadUrl, { method: "PUT", body: content });
    expect(uploaded.status).toBe(204);
    await json("POST", `/outbox/${outboxMessageId}/attachments/${outboxAttachmentId}/complete`);
  };

  test.afterAll(() => eraseTenant(json, identity));

  test("it arrives once from the second account, also after the first is removed", async () => {
    test.setTimeout(300_000);
    const first = await connectSendingAccount(json);
    const second = await connectSendingAccount(json);
    const subject = `From changed ${Date.now()}`;
    const { outboxMessageId } = await json<Draft>("POST", "/outbox", {
      accountId: first.accountId,
      toAddresses: [RECIPIENT],
      subject,
      textBody: "Written on the first account.",
    });
    for (const file of FILES) await attach(outboxMessageId, file);
    const saved = await json<Draft>("GET", `/outbox/${outboxMessageId}`);

    const moved = await json<Draft>("PATCH", `/outbox/${outboxMessageId}`, {
      accountId: second.accountId,
    });
    expect(moved.outboxMessageId).not.toBe(outboxMessageId);
    expect((await request("GET", `/outbox/${outboxMessageId}`)).status).toBe(404);

    const statuses = ({ attachments }: Draft): Promise<number[]> =>
      Promise.all(
        attachments.map(async ({ contentUrl }) => {
          const response = await fetchAs(contentUrl);
          await response.body?.cancel();
          return response.status;
        }),
      );
    expect(await statuses(saved)).toEqual([200, 200]);
    await json("DELETE", `/accounts/${first.accountId}`);
    await waitFor(
      () => statuses(saved),
      (seen) => seen.every((status) => status === 404),
      { timeoutMs: 60_000, what: "the files of the first account to be removed" },
    );
    expect(await statuses(moved)).toEqual([200, 200]);

    await json("POST", `/outbox/${moved.outboxMessageId}/send`);
    const accepted = await waitForAcceptedMessage(subject);
    expect(await readAcceptedEnvelope(accepted.id)).toEqual({
      from: second.imapUser,
      to: [RECIPIENT],
      cc: [],
      bcc: [],
      returnPath: second.imapUser,
    });
    expect(filesIn(await readMimeShapeOfRaw(accepted.raw))).toEqual(SENT_FILES);

    const isSubject = (seen: string) => seen === subject;
    await waitForServerMailbox(second.imapUser, "Sent", (seen) => seen.some(isSubject), {
      what: `"${subject}" in Sent`,
    });
    expect(filesIn(await readMimeShape(second.imapUser, "Sent", subject))).toEqual(SENT_FILES);
    await new Promise((quiet) => setTimeout(quiet, QUIET_WINDOW_MS));
    expect(await countAcceptedMessages(subject)).toBe(1);
    expect((await listServerSubjects(second.imapUser, "Sent")).filter(isSubject)).toHaveLength(1);
    expect((await listServerSubjects(first.imapUser, "Sent")).filter(isSubject)).toEqual([]);
  });
});
