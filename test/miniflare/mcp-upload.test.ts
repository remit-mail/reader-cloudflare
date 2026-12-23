import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import {
  buildOutboxAttachmentKey,
  signStoragePath,
  UPLOAD_URL_SIGNING_LABEL,
} from "@remit/storage-service";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { recordTenantEmail } from "../../src/tenant-email";
import { toolCall } from "../fixtures/mcp-tool-call";
import { seedAccount } from "../fixtures/tenant-account";

const SECRET = "mcp-upload-test-secret-of-at-least-32-chars";
const FILE = "%PDF a file for a draft";

const { DB, MAIL, TENANT_MAIL } = testEnv as unknown as Env;
const env = {
  DB,
  MAIL,
  TENANT_MAIL,
  PUBLIC_ORIGIN: "http://localhost",
  AGENT_TENANT: "agent",
  MCP_AUTH_SECRET: { get: async () => SECRET },
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
  LOGIN_OPERATOR: { isDisabled: async (email: string) => email.startsWith("disabled") },
} as unknown as Env;

/** A person whose assistant made a draft and asked to upload `FILE` to it. */
const uploadOf = async (tenantId: string) => {
  const accountConfigId = deriveAccountConfigId(tenantId);
  await recordTenantEmail(DB, tenantId, `${tenantId}@remit.test`);
  const callTool = <T>(name: string, args: Record<string, unknown>): Promise<T> =>
    runInDurableObject(TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)), async (object) => {
      const { env: own } = object as unknown as { env: Env };
      Object.assign(own, { MCP_AUTH_SECRET: env.MCP_AUTH_SECRET });
      const response = await (object as TenantMail).mcp(
        toolCall(name, args),
        { userId: tenantId, scopes: MCP_SCOPES },
        `${tenantId}@remit.test`,
        false,
        "mcp-upload",
      );
      const { result } = (await response.json()) as { result: { content: { text: string }[] } };
      return JSON.parse(result.content[0]?.text ?? "");
    });
  const accountId = await runInDurableObject(
    TENANT_MAIL.get(TENANT_MAIL.idFromName(tenantId)),
    async (object) =>
      seedAccount(
        (object as unknown as { mail: Parameters<typeof seedAccount>[0] }).mail,
        accountConfigId,
      ),
  );
  const { outboxMessageId } = await callTool<{ outboxMessageId: string }>("create_outbox_message", {
    accountId,
    toAddresses: ["you@example.test"],
    subject: "With a file",
    textBody: "See the file.",
  });
  const { uploadUrl, outboxAttachmentId } = await callTool<{
    uploadUrl: string;
    outboxAttachmentId: string;
  }>("mint_outbox_attachment", {
    outboxMessageId,
    filename: "file.pdf",
    contentType: "application/pdf",
    sizeBytes: FILE.length,
  });
  return {
    callTool,
    ids: { outboxMessageId, outboxAttachmentId },
    link: new URL(uploadUrl),
    key: buildOutboxAttachmentKey(accountConfigId, accountId, outboxMessageId, outboxAttachmentId),
  };
};

// No header names a person, as from a command line that Access lets through.
const send = (url: URL, body: string = FILE, method = "PUT"): Promise<Response> =>
  worker.fetch(
    new Request(url, { method, body, headers: { "content-length": String(body.length) } }),
    env,
  );

const stored = async (key: string) => (await MAIL.get(key))?.text();

it("takes the one file its link was made for, until the draft holds it", async () => {
  const { callTool, ids, link, key } = await uploadOf("assistant");
  expect(link.pathname).toBe(`/mcp/outbox-upload/${key}`);

  expect((await send(link)).status).toBe(204);
  expect(await stored(key)).toBe(FILE);
  expect(await callTool("complete_outbox_attachment", ids)).toMatchObject({
    filename: "file.pdf",
    sizeBytes: FILE.length,
  });

  expect((await send(link, FILE.toUpperCase())).status).toBe(409);
  expect(await stored(key)).toBe(FILE);
});

it("refuses a link that is changed, expired or used for something else", async () => {
  const { link, key } = await uploadOf("attacked");
  const other = await uploadOf("someone-else");
  const changed = (change: (url: URL) => void): URL => {
    const url = new URL(link);
    change(url);
    return url;
  };
  const signedFor = (label: string, exp: number): URL =>
    changed(({ searchParams }) => {
      searchParams.set("exp", String(exp));
      searchParams.set("sig", signStoragePath(SECRET, label, key, [exp, FILE.length]));
    });
  const now = Math.floor(Date.now() / 1000);

  const attempts: [string, string, URL, string?, string?][] = [
    ["no signature", "401 missing", changed((url) => url.searchParams.delete("sig"))],
    ["no query", "403 malformed", changed((url) => (url.search = ""))],
    [
      "another signature",
      "403 bad-signature",
      changed((url) => url.searchParams.set("sig", "A".repeat(43))),
    ],
    [
      "a later expiry",
      "403 bad-signature",
      changed((url) => url.searchParams.set("exp", String(now + 9999))),
    ],
    [
      "a larger size",
      "403 bad-signature",
      changed((url) => url.searchParams.set("max", "9999")),
      "x".repeat(9999),
    ],
    [
      "the file of someone else",
      "403 bad-signature",
      changed((url) => (url.pathname = other.link.pathname)),
    ],
    ["another path", "404", changed((url) => (url.pathname = "/mcp/outbox-upload/accounts/x"))],
    ["an expired link", "403 expired", signedFor(UPLOAD_URL_SIGNING_LABEL, now - 1)],
    [
      "a link signed for something else",
      "403 bad-signature",
      signedFor("another-label", now + 900),
    ],
    ["a longer file", "400", link, `${FILE}!`],
    ["a shorter file", "400", link, FILE.slice(1)],
    ["another method", "405", link, FILE, "POST"],
  ];
  for (const [what, refusal, url, body, method] of attempts) {
    const response = await send(url, body, method);
    const [status, reason = ""] = refusal.split(" ");
    expect(response.status, what).toBe(Number(status));
    expect(await response.text(), what).toContain(reason);
  }
  expect(await stored(key)).toBeUndefined();
  expect(await stored(other.key)).toBeUndefined();
});

it("refuses a link once its draft is deleted or its person is disabled", async () => {
  const deleted = await uploadOf("changed-mind");
  await deleted.callTool("delete_outbox_message", {
    outboxMessageId: deleted.ids.outboxMessageId,
  });
  expect((await send(deleted.link)).status).toBe(409);
  expect(await stored(deleted.key)).toBeUndefined();

  const disabled = await uploadOf("disabled-person");
  expect((await send(disabled.link)).status).toBe(403);
  expect(await stored(disabled.key)).toBeUndefined();
});
