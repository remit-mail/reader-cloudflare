import {
  outboxAttachmentOperationsCompleteOutboxAttachment,
  outboxDetailOperationsDeleteOutboxMessage,
  outboxDetailOperationsGetOutboxMessage,
  outboxDetailOperationsMintOutboxAttachment,
  outboxDetailOperationsSendOutboxMessage,
  outboxOperationsCreateOutboxMessage,
  outboxOperationsListOutboxMessages,
} from "@remit/api-http-client";
import { accessHeaders, must, succeeds, type Target } from "./dev-api.ts";
import { runOperator } from "./run-operator.ts";
import { DEV } from "./stages.mjs";

const STEP = "put mail back";
// Not the prefix that smoke:dev cleans up by: a mail on "Queued" can't be deleted.
const SUBJECT = "Restore smoke";
const FILE = "the file of draft B\n";
const MINUTE_MS = 60_000;

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

const inOutbox = async (): Promise<ReadonlyMap<string, string>> => {
  const { items } = await must("outbox list", outboxOperationsListOutboxMessages());
  return new Map(items.map(({ outboxMessageId, status }) => [outboxMessageId, status]));
};

/**
 * A real restore of the agent's own mail database, and its undo, with the command that
 * people run. It goes back to an exact bookmark: a time can be two minutes off, and that
 * is no fault.
 */
export const checkMailRestore = async (target: Target, accountId: string): Promise<void> => {
  // The agent token has no email address, and its tenant id is its client id.
  const restoreTo = (bookmark: string): { undoBookmark: string } =>
    runOperator(DEV, "restore-mail", target.clientId, bookmark);
  const write = async (what: string): Promise<string> => {
    const { outboxMessageId } = await must(
      `create ${what}`,
      outboxOperationsCreateOutboxMessage({
        body: {
          accountId,
          toAddresses: ["smoke@example.com"],
          subject: `${SUBJECT} ${what}`,
          textBody: "Never sent.\n",
        },
      }),
    );
    return outboxMessageId;
  };
  const expectOutbox = async (when: string, there: Record<string, string>, gone: string) => {
    const found = await inOutbox();
    const wrong = Object.entries(there).filter(([id, status]) => found.get(id) !== status);
    if (wrong.length > 0 || found.has(gone)) {
      fail(
        `${when}: expected ${JSON.stringify(there)} and not ${gone}, found ${JSON.stringify([...found])}`,
      );
    }
    console.log(`${STEP}: ${when}: ok`);
  };

  // This account can't send, so the mail stays at "queued" or turns "blocked". A restore stops both.
  const waiting = await write("waiting mail");
  await must(
    "send the waiting mail",
    outboxDetailOperationsSendOutboxMessage({ path: { outboxMessageId: waiting } }),
  );
  const draftA = await write("draft A");
  // The Worker refuses a time that is later than its own clock, and this machine's may run ahead.
  // The restore goes to `now`, the exact bookmark of this call, whatever time is asked.
  const time = new Date(Date.now() - MINUTE_MS).toISOString();
  const points = runOperator<{ now: string }>(DEV, "mail-points", target.clientId, time);
  console.log(`${STEP}: points ${JSON.stringify(points)}`);

  await succeeds(
    "delete draft A",
    outboxDetailOperationsDeleteOutboxMessage({ path: { outboxMessageId: draftA } }),
  );
  const draftB = await write("draft B");
  const { outboxAttachmentId, uploadUrl } = await must(
    "reserve the file of draft B",
    outboxDetailOperationsMintOutboxAttachment({
      path: { outboxMessageId: draftB },
      body: { filename: "b.txt", contentType: "text/plain", sizeBytes: FILE.length },
    }),
  );
  const uploaded = await fetch(new URL(uploadUrl, target.appUrl), {
    method: "PUT",
    headers: accessHeaders(target),
    body: FILE,
  });
  if (uploaded.status !== 204) fail(`the upload of a file answered ${uploaded.status}`);
  await must(
    "complete the file of draft B",
    outboxAttachmentOperationsCompleteOutboxAttachment({
      path: { outboxMessageId: draftB, outboxAttachmentId },
    }),
  );

  const back = restoreTo(points.now);
  console.log(`${STEP}: ${JSON.stringify(back)}`);
  await expectOutbox("after the restore", { [draftA]: "draft", [waiting]: "unfiled" }, draftB);

  restoreTo(back.undoBookmark);
  await expectOutbox("after the undo", { [draftB]: "draft", [waiting]: "unfiled" }, draftA);
  const { attachments } = await must(
    "read draft B",
    outboxDetailOperationsGetOutboxMessage({ path: { outboxMessageId: draftB } }),
  );
  const file = await fetch(new URL(attachments[0]?.contentUrl ?? "", target.appUrl), {
    headers: accessHeaders(target),
  });
  if ((await file.text()) !== FILE) fail(`the file of draft B answered ${file.status}`);

  for (const outboxMessageId of [draftB, waiting]) {
    await succeeds(
      "delete what is left",
      outboxDetailOperationsDeleteOutboxMessage({ path: { outboxMessageId } }),
    );
  }
};
