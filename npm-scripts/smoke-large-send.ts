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

const STEP = "send 25 MiB";
const SUBJECT = "Large smoke";
// The most that the files of one mail may hold.
const FILE_BYTES = 25 * 1024 * 1024;
// A mail carries a file as base64, in lines of 76 characters.
const BASE64_BYTES = Math.ceil(FILE_BYTES / 3) * 4;
const MAIL_BYTES = BASE64_BYTES + 2 * Math.floor(BASE64_BYTES / 76);
const SENT_WITHIN_MS = 120_000;
const LOOK_EVERY_MS = 1_000;
const UNDER_WAY: readonly string[] = ["queued", "sending"];

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

const remove = (outboxMessageId: string): Promise<void> =>
  succeeds(
    "delete the large mail",
    outboxDetailOperationsDeleteOutboxMessage({ path: { outboxMessageId } }),
  );

/**
 * Sends a mail with the largest file. The mail server in the memory of dev's jobs Worker refuses it
 * with the number of bytes it got, so the whole mail went through the Worker and nothing left it.
 */
export const checkLargeSend = async (target: Target, accountId: string): Promise<void> => {
  const { items } = await must("outbox list", outboxOperationsListOutboxMessages());
  for (const { outboxMessageId, subject, status } of items) {
    if (subject === SUBJECT && !UNDER_WAY.includes(status)) await remove(outboxMessageId);
  }

  const { outboxMessageId } = await must(
    "create the large mail",
    outboxOperationsCreateOutboxMessage({
      body: {
        accountId,
        toAddresses: ["smoke@example.com"],
        subject: SUBJECT,
        textBody: "Refused on dev.\n",
      },
    }),
  );
  const path = { outboxMessageId };
  const { outboxAttachmentId, uploadUrl } = await must(
    "reserve the large file",
    outboxDetailOperationsMintOutboxAttachment({
      path,
      body: {
        filename: "large.bin",
        contentType: "application/octet-stream",
        sizeBytes: FILE_BYTES,
      },
    }),
  );
  const uploaded = await fetch(new URL(uploadUrl, target.appUrl), {
    method: "PUT",
    headers: accessHeaders(target),
    body: Buffer.alloc(FILE_BYTES, "A"),
  });
  if (uploaded.status !== 204) fail(`the upload of the file answered ${uploaded.status}`);
  await must(
    "complete the large file",
    outboxAttachmentOperationsCompleteOutboxAttachment({ path: { ...path, outboxAttachmentId } }),
  );

  const asked = Date.now();
  await must("send the large mail", outboxDetailOperationsSendOutboxMessage({ path }));
  for (;;) {
    const { status, lastError } = await must(
      "read the large mail",
      outboxDetailOperationsGetOutboxMessage({ path }),
    );
    const tookMs = Date.now() - asked;
    if (!UNDER_WAY.includes(status)) {
      const got = Number(/got (\d+) bytes/.exec(lastError ?? "")?.[1] ?? 0);
      if (status !== "failed" || got < MAIL_BYTES) {
        fail(`expected a refusal after ${MAIL_BYTES} bytes, found "${status}": ${lastError}`);
      }
      console.log(`${STEP}: ok, refused after ${got} bytes in ${tookMs}ms`);
      return remove(outboxMessageId);
    }
    if (tookMs > SENT_WITHIN_MS) fail(`still "${status}" after ${tookMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
  }
};
