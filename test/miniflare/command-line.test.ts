import { Buffer } from "node:buffer";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import { describe, expect, it } from "vitest";
import { API_BODY_MAX_BYTES, MCP_BODY_MAX_BYTES } from "../../src/api/host-limits";
import { toolCall } from "../fixtures/mcp-tool-call";
import { ORIGIN, personAt, type SignIn, signIn, workerWith } from "../fixtures/sign-in";
import { accountIn, folderIn, syncFolder } from "../fixtures/tenant-mail";

const FILE = "%PDF a file in a draft.";

const send = workerWith();

const commandLineOf = (email: string, scopes: readonly string[] = MCP_SCOPES) =>
  signIn(email, "/mcp/api", scopes);

const bearer = ({ token }: SignIn) => ({ authorization: `Bearer ${token}` });

const json = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as Record<string, unknown>,
});

/** What the command line sends: the path of the contract, and its token. */
const callWith =
  (app: SignIn, through = send) =>
  (method: string, path: string, body?: unknown) => {
    const text = JSON.stringify(body);
    return through(
      new Request(`${ORIGIN}/mcp/api${path}`, {
        method,
        headers: {
          ...bearer(app),
          ...(text && { "content-type": "application/json", "content-length": `${text.length}` }),
        },
        ...(text && { body: text }),
      }),
    );
  };

const open = (link: string, app: SignIn) => send(new Request(link, { headers: bearer(app) }));

const ask = (app: SignIn, tool: string, args: Record<string, unknown> = {}, through = send) =>
  through(toolCall(tool, args, bearer(app)));

const resultOf = async (response: Response): Promise<Record<string, unknown>> => {
  const { result } = (await response.json()) as { result: { content: { text: string }[] } };
  return JSON.parse(result.content[0]?.text ?? "");
};

type Person = Awaited<ReturnType<typeof personAt>>;

const answeredBy =
  (call: ReturnType<typeof callWith>) => async (method: string, path: string, body?: unknown) => {
    const response = await call(method, path, body);
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return response.json<Record<string, string>>();
  };

/** An account with these mails in its inbox, in this order, and none of their text yet. */
const inboxWith = (person: Person, subjects: readonly string[]) =>
  person.inObject(async (stores) => {
    const { accountConfigId } = person;
    const accountId = await accountIn(stores.mail, accountConfigId);
    const mailboxId = await folderIn(stores.mail, accountId, "INBOX");
    const server = new FakeImapServer();
    server.addFolder("INBOX");
    for (const subject of subjects) {
      server.deliver("INBOX", eml({ Subject: subject, "Message-ID": `<${subject}@remit.test>` }));
    }
    await syncFolder(stores, server, mailboxId, accountId, accountConfigId);
    const listed = await stores.mail.message.listAllByMailbox(mailboxId);
    return { accountId, messageIds: listed.map(({ messageId }) => messageId) };
  });

const textArrives = (person: Person, accountId: string, messageId: string | undefined) =>
  person.inObject(async ({ storage }) => {
    if (messageId === undefined) throw new Error("the mail is not listed");
    const { accountConfigId } = person;
    const content = Buffer.from("Subject: whole\r\n\r\nAll of it.\r\n");
    await storage.storeMessageBody({ accountConfigId, accountId, messageId, content });
  });

/** Asks for a copy of all mail, runs its job, and reads the answer. */
const copyOf = async (person: Person, answered: ReturnType<typeof answeredBy>) => {
  const { exportId = "" } = await answered("POST", "/me/export");
  const job = person.jobs.find(({ event }) => event.type === "AccountExport");
  if (job === undefined) throw new Error("the copy is on the queue");
  expect(await person.deliver(job)).toBe("Acked");
  return { exportId, ...(await answered("GET", `/me/export/${exportId}`)) };
};

/** A person with a draft that holds a file and with a copy of their one mail, and the links to both. */
const withFiles = async (email: string) => {
  const person = await personAt(email);
  const app = await commandLineOf(email);
  const call = callWith(app);
  const answered = answeredBy(call);
  const { accountId, messageIds } = await inboxWith(person, ["whole"]);
  await textArrives(person, accountId, messageIds[0]);
  const { outboxMessageId = "" } = await answered("POST", "/outbox", {
    accountId,
    toAddresses: ["you@example.test"],
    subject: `The draft of ${email}`,
    textBody: "See the file.",
  });
  const { uploadUrl = "", outboxAttachmentId } = await answered(
    "POST",
    `/outbox/${outboxMessageId}/attachments`,
    { filename: "file.pdf", contentType: "application/pdf", sizeBytes: FILE.length },
  );
  const uploaded = await send(
    new Request(uploadUrl, {
      method: "PUT",
      body: FILE,
      headers: { "content-type": "application/pdf", "content-length": `${FILE.length}` },
    }),
  );
  expect(uploaded.status, await uploaded.text()).toBe(204);
  const { contentUrl = "" } = await answered(
    "POST",
    `/outbox/${outboxMessageId}/attachments/${outboxAttachmentId}/complete`,
  );

  const { exportId, downloadUrl = "" } = await copyOf(person, answered);
  return {
    app,
    call,
    outboxMessageId,
    exportId,
    fileLink: contentUrl,
    copyLink: downloadUrl,
  };
};

describe("the two doors", () => {
  it("keep each other's tokens out, and a disconnected one", async () => {
    await personAt("doors@remit.test");
    const commandLine = await commandLineOf("doors@remit.test");
    const assistant = await signIn("doors@remit.test", "/mcp", MCP_SCOPES);
    const listCalendars = (app: SignIn) => callWith(app)("GET", "/calendars");

    expect((await listCalendars(commandLine)).status).toBe(200);
    expect((await ask(assistant, "list_calendars")).status).toBe(200);

    expect(await json(await listCalendars(assistant))).toEqual({
      status: 401,
      body: { code: "unauthorized", message: "The access token is for a different resource" },
    });
    expect(await json(await ask(commandLine, "list_calendars"))).toMatchObject({
      status: 401,
      body: { error_description: "The access token is for a different resource" },
    });

    await commandLine.disconnect();
    expect(await json(await listCalendars(commandLine))).toMatchObject({
      status: 401,
      body: { code: "unauthorized" },
    });
    expect((await ask(assistant, "list_calendars")).status).toBe(200);
  });

  it("tell a command line without a token where to sign in", async () => {
    const refused = await send(new Request(`${ORIGIN}/mcp/api/calendars`));
    expect(refused.status).toBe(401);
    const metadata = /resource_metadata="([^"]*)"/.exec(
      refused.headers.get("www-authenticate") ?? "",
    )?.[1];
    expect(await json(await send(new Request(metadata ?? "")))).toMatchObject({
      status: 200,
      body: { resource: `${ORIGIN}/mcp/api`, authorization_servers: [ORIGIN] },
    });
  });
});

describe("the links in an answer", () => {
  it("open with the token of the command line that got them, and with nothing else", async () => {
    const { app, fileLink, copyLink } = await withFiles("links@remit.test");
    const assistant = await signIn("links@remit.test", "/mcp", MCP_SCOPES);
    const sender = await commandLineOf("links@remit.test", ["mail:send"]);

    for (const link of [fileLink, copyLink]) {
      expect(link).toMatch(`${ORIGIN}/mcp/api/`);
      expect((await send(new Request(link))).status).toBe(401);
      expect((await open(link, assistant)).status).toBe(401);
      expect(await json(await open(link, sender))).toMatchObject({
        status: 403,
        body: { code: "forbidden", details: { scope: "mail:read" } },
      });
    }
    expect(await (await open(fileLink, app)).text()).toBe(FILE);
    const copy = await open(copyLink, app);
    expect(copy.headers.get("content-type")).toBe("application/zip");
    // The names of the files are not compressed.
    expect(await copy.text()).toMatch(/\.eml[\s\S]*about-this-copy\.txt/);

    await app.disconnect();
    expect((await open(fileLink, app)).status).toBe(401);
  });
});

describe("a copy of all mail", () => {
  it("says how many mails are missing, and has their text fetched", async () => {
    const person = await personAt("copier@remit.test");
    const { accountId, messageIds } = await inboxWith(person, ["whole", "waiting"]);
    const [whole, waiting] = messageIds;
    await textArrives(person, accountId, whole);

    const answered = answeredBy(callWith(await commandLineOf("copier@remit.test")));
    const { missingMailCount } = await copyOf(person, answered);

    expect(missingMailCount).toBe(1);
    expect(person.jobs.filter(({ event }) => event.type === "SYNC_MESSAGE_BODY")).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ messageIds: [waiting] }) }),
    ]);
  });
});

describe("one person's token", () => {
  it("never reaches the mail or the files of somebody else", async () => {
    const theirs = await withFiles("one@remit.test");
    const mine = await withFiles("other@remit.test");

    for (const path of [`/outbox/${theirs.outboxMessageId}`, `/me/export/${theirs.exportId}`]) {
      expect((await theirs.call("GET", path)).status).toBe(200);
      expect((await mine.call("GET", path)).status, path).toBe(404);
    }
    const { body } = await json(await mine.call("GET", "/outbox"));
    expect(body.items).toEqual([
      expect.objectContaining({ subject: "The draft of other@remit.test" }),
    ]);
    for (const link of [theirs.fileLink, theirs.copyLink]) {
      expect((await open(link, theirs.app)).status).toBe(200);
      expect((await open(link, mine.app)).status, link).toBe(404);
    }
  });
});

describe("the limits", () => {
  it("count each person's requests at both doors together, and stop nobody else", async () => {
    await personAt("busy@remit.test");
    await personAt("calm@remit.test");
    const busy = await commandLineOf("busy@remit.test");
    const assistant = await signIn("busy@remit.test", "/mcp", MCP_SCOPES);
    const calm = await commandLineOf("calm@remit.test");
    const left = new Map<string, number>();
    const through = workerWith(async ({ key }) => {
      left.set(key, (left.get(key) ?? 3) - 1);
      return { success: (left.get(key) ?? 0) >= 0 };
    });
    const calendars = (app: SignIn) => callWith(app, through)("GET", "/calendars");
    const linkOf = (app: SignIn) => callWith(app, through)("GET", "/content/accounts/x");

    expect((await calendars(busy)).status).toBe(200);
    expect((await linkOf(busy)).status).toBe(404);
    expect((await ask(assistant, "list_calendars", {}, through)).status).toBe(200);

    const refused = await calendars(busy);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await json(refused)).toMatchObject({ status: 429, body: { code: "RateLimited" } });
    expect((await linkOf(busy)).status).toBe(429);
    expect((await ask(assistant, "list_calendars", {}, through)).status).toBe(429);

    expect((await calendars(calm)).status).toBe(200);
  });

  it("refuse a request that is too large at either door and at the sign-in, before a token is read", async () => {
    const streamed = (bytes: number) =>
      new Blob([new Uint8Array(bytes)]).stream() as ReadableStream<Uint8Array>;
    const post = (path: string, bytes: number, declared: boolean) =>
      send(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          body: streamed(bytes),
          headers: declared ? { "content-length": `${bytes}` } : {},
        }),
      );

    for (const [path, limit] of [
      ["/mcp/api/outbox", API_BODY_MAX_BYTES],
      ["/mcp", MCP_BODY_MAX_BYTES],
      ["/auth/oauth2/token", MCP_BODY_MAX_BYTES],
    ] as const) {
      expect(await json(await post(path, limit + 1, true)), path).toMatchObject({
        status: 413,
        body: { code: "PayloadTooLarge" },
      });
      expect((await post(path, limit, true)).status, path).not.toBe(413);
    }
    // The API here takes no body without its size, and the assistant's door counts it.
    expect((await post("/mcp/api/outbox", 1, false)).status).toBe(411);
    expect((await post("/mcp", MCP_BODY_MAX_BYTES + 1, false)).status).toBe(413);
    expect((await post("/mcp", MCP_BODY_MAX_BYTES, false)).status).toBe(401);
  });
});

/** A person with two mails in Trash and one in a folder of their own. */
const withTrash = async (email: string) => {
  const person = await personAt(email);
  const server = new FakeImapServer();
  const ids = await person.inObject(async (stores) => {
    const { mail } = stores;
    const accountId = await accountIn(mail, person.accountConfigId);
    const filled = async (path: string, subjects: string[]) => {
      const mailboxId = await folderIn(mail, accountId, path);
      server.addFolder(path);
      for (const subject of subjects) {
        server.deliver(path, eml({ Subject: subject, "Message-ID": `<${subject}@remit.test>` }));
      }
      await syncFolder(stores, server, mailboxId, accountId, person.accountConfigId);
      return mailboxId;
    };
    const trashId = await filled("Trash", ["first", "second"]);
    await mail.mailboxSpecialUse.create(trashId, "Trash");
    const [chosen] = await mail.message.listAllByMailbox(trashId);
    return { accountId, folderId: await filled("Old", ["third"]), messageId: chosen?.messageId };
  });
  return { ...ids, jobs: person.jobs, call: callWith(await commandLineOf(email)) };
};

const unconfirmed = {
  status: 400,
  body: { code: "invalid_request", message: "Invalid request: confirmation is required." },
};

describe("erasing", () => {
  it("empties Trash after a confirmation, for an assistant and for a command line", async () => {
    const { accountId, jobs, call } = await withTrash("eraser@remit.test");
    const assistant = await signIn("eraser@remit.test", "/mcp", MCP_SCOPES);
    const erases = () => jobs.filter(({ event }) => event.type === "EMPTY_TRASH");

    expect(await resultOf(await ask(assistant, "empty_trash", { accountId }))).toMatchObject({
      erased: 0,
      confirmation: expect.any(String),
    });
    expect(await json(await call("POST", `/accounts/${accountId}/trash/empty`))).toEqual(
      unconfirmed,
    );
    expect(erases()).toEqual([]);

    const { body } = await json(await call("GET", `/accounts/${accountId}/trash`));
    expect(body).toMatchObject({ messageCount: 2 });
    const query = new URLSearchParams({ confirmation: String(body.confirmation) });
    expect(await json(await call("POST", `/accounts/${accountId}/trash/empty?${query}`))).toEqual({
      status: 200,
      body: { deletedCount: 2 },
    });
    expect(erases()).toHaveLength(1);
  });

  it("starts nothing for chosen mail, a folder or an account until a command line says what goes", async () => {
    const { accountId, folderId, messageId, jobs, call } = await withTrash("chooser@remit.test");
    const folder = `/accounts/${accountId}/mailboxes/${folderId}?permanent=true`;
    const erase = { messageIds: [messageId], permanent: true };

    for (const refused of [
      await call("POST", "/messages/delete", erase),
      await call("DELETE", folder),
      await call("DELETE", `/accounts/${accountId}`),
    ]) {
      expect(await json(refused)).toEqual(unconfirmed);
    }
    expect(jobs).toEqual([]);

    const started = () => jobs.map(({ event }) => event.type);
    expect(await json(await call("POST", "/messages/delete?confirmation=1", erase))).toEqual({
      status: 200,
      body: { successCount: 1, failureCount: 0 },
    });
    expect(started()).toEqual(["MESSAGE_DELETE"]);
    expect((await call("DELETE", `${folder}&confirmation=1`)).status).toBe(204);
    expect(started()).toEqual(["MESSAGE_DELETE", "MAILBOX_DELETE"]);
    const account = await call("DELETE", `/accounts/${accountId}?confirmation=me@example.test`);
    expect(account.status).toBeLessThan(300);
    expect(started()).toHaveLength(3);
  });
});
