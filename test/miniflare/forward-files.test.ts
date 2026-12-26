import { env as testEnv } from "cloudflare:workers";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { buildOutboxAttachmentPrefix } from "@remit/storage-service";
import { expect, inject, it } from "vitest";
import type { Env } from "../../src/env";
import { restoreMail } from "../../src/mail-restore";
import { personWith } from "../fixtures/person";
import { remember } from "../fixtures/point-in-time";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

const { smtpPort, control } = inject("mailServers").forwardFiles;

const mailServer = async (method: "GET" | "POST", path = "/"): Promise<{ mails: number }> =>
  (await fetch(`${control}${path}`, { method })).json();

interface File {
  readonly name: string;
  readonly type: string;
  readonly content: string;
  readonly disposition: "attachment" | "inline";
}

const PLAN: File = {
  name: "plan.pdf",
  type: "application/pdf",
  content: "%PDF-1.4 the plan",
  disposition: "attachment",
};
const PHOTO: File = {
  name: "photo.png",
  type: "image/png",
  content: "\x89PNG the photo",
  disposition: "inline",
};
const TEXT = "The text of the original.";

/** A mail that arrived with this text and these files. */
const original = (files: readonly File[], text: string) => {
  const parts = [
    `Content-Type: text/plain\r\n\r\n${text}`,
    ...files.map((file) =>
      [
        `Content-Type: ${file.type}`,
        `Content-Disposition: ${file.disposition}; filename="${file.name}"`,
        "Content-Transfer-Encoding: base64",
        "",
        btoa(file.content),
      ].join("\r\n"),
    ),
  ];
  const described = [
    { type: "text/plain", size: text.length },
    ...files.map((file) => ({
      type: file.type,
      size: file.content.length,
      disposition: file.disposition,
      dispositionParameters: { filename: file.name },
    })),
  ];
  return {
    raw: eml(
      {
        Subject: "Original",
        "Message-ID": "<original@example.test>",
        "Content-Type": 'multipart/mixed; boundary="part"',
      },
      `${parts.map((part) => `--part\r\n${part}\r\n`).join("")}--part--`,
    ),
    bodyStructure: {
      type: "multipart/mixed",
      childNodes: described.map((part, index) => ({ ...part, part: String(index + 1) })),
    },
  };
};

/** The files of the last mail, by name, as its receiver gets them. */
const filesReceived = async (): Promise<Record<string, string>> => {
  const mail = await (await fetch(`${control}/mail`)).text();
  const [, boundary] = /boundary="([^"]+)"/.exec(mail) ?? [];
  return Object.fromEntries(
    mail.split(`--${boundary}`).flatMap((part) => {
      const [, name] = /filename="?([^"\r\n;]+)/.exec(part) ?? [];
      if (name === undefined) return [];
      const content = part.slice(part.indexOf("\r\n\r\n") + 4).trim();
      return [[name, atob(content.replaceAll("\r\n", ""))]];
    }),
  );
};

const asReceived = (files: readonly File[]) =>
  Object.fromEntries(files.map(({ name, content }) => [name, content]));

interface Draft {
  readonly outboxMessageId: string;
  readonly status: string;
  readonly attachments: readonly { readonly filename: string }[];
  readonly attachmentsLeftBehind?: readonly string[];
}

/** Someone who got this mail, and whose send jobs wait until the test delivers them. */
const receiver = async (tenantId: string, { raw, bodyStructure }: ReturnType<typeof original>) => {
  await mailServer("POST", "/reset");
  await mailServer("POST", "/answer");
  const person = await personWith(tenantId);
  const call = (method: string, path: string, body?: unknown) => person.api(method, path, body);
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await call(method, path, body);
    if (!response.ok) throw new Error(`${method} ${path}: ${await response.text()}`);
    return response.json();
  };
  const { accountId } = await api<{ accountId: string }>("POST", "/accounts", {
    email: `${tenantId}@remit.test`,
    username: tenantId,
    password: "password",
    imapHost: "127.0.0.1",
    imapPort: 1,
    imapTls: false,
    imapStartTls: false,
    smtpEnabled: true,
    smtpHost: "127.0.0.1",
    smtpPort,
    smtpTls: false,
    smtpStartTls: false,
  });
  const messageId = await person.inObject(async (stores) => {
    const { mail, storage } = stores;
    const { accountConfigId } = person;
    const inbox = await folderIn(mail, accountId, "INBOX");
    const server = new FakeImapServer();
    server.addFolder("INBOX");
    server.deliver("INBOX", raw, { bodyStructure });
    const { syncedMessageIds } = await syncFolder(
      stores,
      server,
      inbox,
      accountId,
      accountConfigId,
    );
    const [id = ""] = syncedMessageIds;
    const { uri } = await storage.storeMessageBody({
      accountConfigId,
      accountId,
      messageId: id,
      content: raw,
    });
    await mail.message.update(id, { bodyStorageKey: uri });
    return id;
  });
  return {
    ...person,
    accountId,
    messageId,
    call,
    api,
    draft: (id: string) => api<Draft>("GET", `/outbox/${id}`),
    copy: (id: string, partPath: string) =>
      call("POST", `/outbox/${id}/attachments/from-message`, { messageId, partPath }),
    sends: () => person.jobs.filter(({ event }) => event.type === "SEND_MESSAGE"),
  };
};

it("forwards a mail with a file and a picture whole, and once when its send job comes twice", async () => {
  const mail = await receiver("forward", original([PLAN, PHOTO], TEXT));

  const draft = await mail.api<Draft>("POST", `/messages/${mail.messageId}/draft`, {
    kind: "Forward",
    toAddresses: ["recipient@remit.test"],
  });
  expect(draft.attachmentsLeftBehind).toEqual([]);
  await mail.api("POST", `/outbox/${draft.outboxMessageId}/send`);
  const [job, ...others] = mail.sends();
  if (job === undefined) throw new Error("the send was not queued");
  expect(others).toEqual([]);
  for (const attempt of [1, 2]) expect(await mail.deliver(job, attempt)).toBe("Acked");

  expect(await mailServer("GET")).toMatchObject({ mails: 1 });
  expect(await filesReceived()).toEqual(asReceived([PLAN, PHOTO]));
  expect(await (await fetch(`${control}/mail`)).text()).toContain(TEXT);
});

it("sends no forward that has only some of its files, and one copy of each once it is complete", async () => {
  const mail = await receiver("half", original([PLAN, PHOTO], TEXT));
  const { outboxMessageId: id } = await mail.api<Draft>("POST", "/outbox", {
    accountId: mail.accountId,
    toAddresses: ["recipient@remit.test"],
    subject: "Fwd: Original",
    textBody: "See the files.",
    missingOriginalId: mail.messageId,
  });
  expect((await mail.copy(id, "2")).status).toBe(200);
  // The second file breaks off while it is stored.
  await mail.inObject(({ storage }, state) => {
    storage.storeOutboxAttachment = async () => {
      state.abort();
      throw new Error("stopped");
    };
  });
  await mail.copy(id, "3").catch(() => {});
  await mail.inObject(() => {});

  const refusal = await mail.call("POST", `/outbox/${id}/send`);
  expect(refusal.status).toBe(400);
  expect(await refusal.json()).toMatchObject({ code: "forward_original_missing" });
  expect(mail.sends()).toEqual([]);

  const twiceAtOnce = await Promise.all([mail.copy(id, "3"), mail.copy(id, "3")]);
  expect([...twiceAtOnce, await mail.copy(id, "2")].map(({ status }) => status)).toEqual([
    200, 200, 200,
  ]);
  await mail.api("PATCH", `/outbox/${id}`, { missingOriginalId: null });
  await mail.api("POST", `/outbox/${id}/send`);
  for (const job of mail.sends()) expect(await mail.deliver(job)).toBe("Acked");

  expect(await mailServer("GET")).toMatchObject({ mails: 1 });
  expect(await filesReceived()).toEqual(asReceived([PLAN, PHOTO]));
  expect((await mail.draft(id)).attachments.length).toBe(2);
});

it("queues one send of a forward without its original, once the person says so", async () => {
  const mail = await receiver("without", original([PLAN], TEXT));
  const { outboxMessageId: id } = await mail.api<Draft>("POST", "/outbox", {
    accountId: mail.accountId,
    toAddresses: ["recipient@remit.test"],
    missingOriginalId: mail.messageId,
  });

  const refusal = await mail.call("POST", `/outbox/${id}/send`);
  expect(refusal.status).toBe(400);
  expect(await refusal.json()).toMatchObject({
    code: "forward_original_missing",
    details: { messageId: mail.messageId },
  });
  expect(await mail.draft(id)).toMatchObject({ status: "draft" });
  expect(mail.sends()).toEqual([]);

  await mail.api("POST", `/outbox/${id}/send?withoutOriginal=true`);
  expect(mail.sends()).toHaveLength(1);
});

it("keeps a file for the undo of a restore, also when the forward takes it along again in between", async () => {
  const mail = await receiver("undo", original([PLAN], TEXT));
  const restore = async (bookmark: string) => {
    const restored = await restoreMail(env, "undo", bookmark);
    if (!restored.ok) throw new Error(restored.message);
    await mail.inObject(() => {});
    return restored.undoBookmark;
  };
  const { outboxMessageId: id } = await mail.api<Draft>("POST", "/outbox", {
    accountId: mail.accountId,
    toAddresses: ["recipient@remit.test"],
    missingOriginalId: mail.messageId,
  });
  const point = await mail.inObject((_, state) => remember(state));
  expect((await mail.copy(id, "2")).status).toBe(200);
  const undoBookmark = await restore(point);

  expect((await mail.draft(id)).attachments).toEqual([]);
  expect((await mail.copy(id, "2")).status).toBe(200);
  await mail.call("DELETE", `/outbox/${id}`);
  await restore(undoBookmark);

  expect((await mail.draft(id)).attachments).toMatchObject([{ filename: PLAN.name }]);
  const prefix = buildOutboxAttachmentPrefix(mail.accountConfigId, mail.accountId, id);
  const [stored] = (await env.MAIL.list({ prefix })).objects;
  expect(await (await env.MAIL.get(stored?.key ?? "none"))?.text()).toBe(PLAN.content);
});

it("shows a mail that went out when its copy for Sent is given up, and never sends it again", async () => {
  const mail = await receiver("not-filed", original([PLAN], TEXT));
  const { outboxMessageId: id } = await mail.api<Draft>(
    "POST",
    `/messages/${mail.messageId}/draft`,
    { kind: "Forward", toAddresses: ["recipient@remit.test"] },
  );
  await mail.api("POST", `/outbox/${id}/send`);
  for (const job of mail.sends()) expect(await mail.deliver(job)).toBe("Acked");
  const filing = mail.jobs.find(({ event }) => event.type === "APPEND_SENT_MESSAGE");
  if (filing === undefined) throw new Error("the copy for Sent was not queued");

  expect(await mail.deliver(filing, 1, "dlq")).toBe("Acked");

  expect(await mail.draft(id)).toMatchObject({
    status: "unfiled",
    sentAt: expect.any(Number),
    lastError: expect.stringContaining("The message was delivered"),
    attachments: [{ filename: PLAN.name }],
  });
  for (const job of mail.sends()) expect(await mail.deliver(job, 2)).toBe("Acked");
  expect(await mailServer("GET")).toMatchObject({ mails: 1 });
});
