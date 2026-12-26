import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { toolCall } from "../fixtures/mcp-tool-call";
import { accountIn, folderIn, storesOf, syncFolder } from "../fixtures/tenant-mail";

const { TENANT_MAIL } = env as unknown as Env;

const TENANT = "quoting";
const MIB = 1024 * 1024;

it("quotes a mail in a reply, and refuses one that takes more memory than a request has", async () => {
  const stub = TENANT_MAIL.get(TENANT_MAIL.idFromName(TENANT));
  await runInDurableObject(stub, async (object: TenantMail, { storage: sqlite }) => {
    const stores = storesOf(object);
    const { mail, storage } = stores;
    const accountConfigId = deriveAccountConfigId(TENANT);
    await ensureAccountConfig(mail.accountConfig, accountConfigId);
    const accountId = await accountIn(mail, accountConfigId);
    const inbox = await folderIn(mail, accountId, "INBOX");
    const server = new FakeImapServer();
    server.addFolder("INBOX");

    const replyTo = async (uid: number, text: string): Promise<string> => {
      const raw = eml({ "Message-ID": `<${uid}@example.test>` }, text);
      server.deliver("INBOX", raw, { uid });
      const { syncedMessageIds } = await syncFolder(
        stores,
        server,
        inbox,
        accountId,
        accountConfigId,
      );
      const [messageId = ""] = syncedMessageIds;
      const { uri } = await storage.storeMessageBody({
        accountConfigId,
        accountId,
        messageId,
        content: raw,
      });
      await mail.message.update(messageId, { bodyStorageKey: uri });
      const response = await object.mcp(
        toolCall("create_message_draft", { messageId, kind: "Reply", textBody: "Thanks." }),
        { userId: TENANT, scopes: MCP_SCOPES },
        `${TENANT}@remit.test`,
        false,
        "message-draft",
      );
      const { result } = (await response.json()) as { result: { content: { text: string }[] } };
      return result.content[0]?.text ?? "";
    };
    const drafts = () => sqlite.sql.exec("SELECT text_body FROM outbox_message").toArray();

    await replyTo(1, "See you there.");
    expect(drafts()).toEqual([{ text_body: expect.stringContaining("> See you there.") }]);

    const refusal = await replyTo(2, "x".repeat(1.5 * MIB));
    expect(refusal.slice(0, 200)).toContain("too large");
    expect(drafts().length).toBe(1);
  });
});
