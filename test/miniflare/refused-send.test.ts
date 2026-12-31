import { env as testEnv } from "cloudflare:workers";
import { UPLOAD_ROUTE_PREFIX } from "@remit/storage-service";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import { senderOn } from "../fixtures/send-in-jobs-worker";

const { MAIL } = testEnv as unknown as Env;
const FILE_BYTES = 25 * 1024 * 1024;

it("takes in a whole mail with 25 MiB on a stage without real mailboxes, and lets none of it out", async () => {
  const mail = await senderOn("refusedSend", "refused", { REFUSING_MAIL_SERVER: "on" });
  const files = `${mail.path}/attachments`;
  const { outboxAttachmentId, uploadUrl } = await mail.api<{
    outboxAttachmentId: string;
    uploadUrl: string;
  }>("POST", files, {
    filename: "large.bin",
    contentType: "application/octet-stream",
    sizeBytes: FILE_BYTES,
  });
  const key = new URL(uploadUrl).pathname.replace(UPLOAD_ROUTE_PREFIX, "");
  await MAIL.put(key, new Uint8Array(FILE_BYTES).fill(65));
  await mail.api("POST", `${files}/${outboxAttachmentId}/complete`);
  await mail.api("POST", `${mail.path}/send`);

  expect(await mail.deliver()).toBe("Acked");

  const { status, lastError = "" } = await mail.api<{ status: string; lastError?: string }>(
    "GET",
    mail.path,
  );
  expect(status).toBe("failed");
  expect(Number(/got (\d+) bytes/.exec(lastError)?.[1])).toBeGreaterThan((FILE_BYTES * 4) / 3);
  expect(await mail.mailServer("GET")).toEqual({ connections: 0, mails: 0 });
  await mail.api("DELETE", mail.path);
  expect(await mail.api("GET", "/outbox")).toMatchObject({ items: [] });
}, 30_000);
