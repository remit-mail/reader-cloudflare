import { expect, test } from "@playwright/test";
import { waitFor } from "../.reader/packages/e2e/src/api.js";
import {
  appendMessages,
  listServerSubjects,
  waitForServerMailbox,
} from "../.reader/packages/e2e/src/imap.js";
import { baseUrl, connectImapAccount, eraseTenant, type Json, tenantJson } from "./tenant";

// The MCP pages refuse an identity that the login Worker does not know.
const PERSON = "person@remit.test";
const QUIET_WINDOW_MS = 5_000;

const proxied = { host: "127.0.0.1", port: Number(process.env.E2E_FAULT_IMAP_PORT) };

const proxy = async (method: string, path: string): Promise<{ cuts: number }> =>
  answered(
    await fetch(`http://127.0.0.1:${process.env.E2E_FAULT_CONTROL_PORT}${path}`, { method }),
  );

const quiet = () => new Promise((resolve) => setTimeout(resolve, QUIET_WINDOW_MS));

const attributeOf = (tag: string, name: string): string =>
  (new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "").replaceAll("&amp;", "&");

const answered = async <T>(response: Response): Promise<T> => {
  if (!response.ok) {
    throw new Error(`${response.url}: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
};

/** The token of an assistant that the person let in on the /device page. */
const assistantToken = async (): Promise<string> => {
  const grantType = "urn:ietf:params:oauth:grant-type:device_code";
  const resource = new URL("/mcp", baseUrl()).href;
  const post = (path: string, fields: Record<string, string>) =>
    fetch(new URL(path, baseUrl()), { method: "POST", body: new URLSearchParams(fields) });
  const { client_id } = await answered<{ client_id: string }>(
    await fetch(new URL("/auth/oauth2/register", baseUrl()), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "e2e",
        grant_types: [grantType],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  const device = await answered<{ device_code: string; verification_uri_complete: string }>(
    await post("/auth/device/code", { client_id, scope: "mail:read mail:actions", resource }),
  );

  // The person presses Approve: the fields of the page's own form, and its button.
  const headers = { "x-dev-identity": PERSON, origin: baseUrl() };
  const page = await (await fetch(device.verification_uri_complete, { headers })).text();
  const form = /<form[^>]*method="post"[\s\S]*?<\/form>/i.exec(page)?.[0] ?? "";
  const button = /<button[^>]*>(?=(?:(?!<\/button>)[\s\S])*Approve)/.exec(form)?.[0] ?? "";
  const pressed = [...(form.match(/<input[^>]*>/g) ?? []), button]
    .map((tag): [string, string] => [attributeOf(tag, "name"), attributeOf(tag, "value")])
    .filter(([name]) => name !== "");
  const approved = await fetch(new URL("/device", baseUrl()), {
    method: "POST",
    headers,
    body: new URLSearchParams(pressed),
  });
  if (!approved.ok) throw new Error(`POST /device answered ${approved.status}`);

  const token = await answered<{ access_token: string }>(
    await post("/auth/oauth2/token", {
      grant_type: grantType,
      device_code: device.device_code,
      client_id,
      resource,
    }),
  );
  return token.access_token;
};

const syncFolder = async (
  json: Json,
  accountId: string,
  path: string,
  count: number,
): Promise<string[]> => {
  const { items } = await json<{ items: { mailboxId: string; fullPath: string }[] }>(
    "GET",
    `/accounts/${accountId}/mailboxes`,
  );
  const folder = items.find(({ fullPath }) => fullPath === path);
  if (folder === undefined) throw new Error(`the account has no ${path}`);
  await json("POST", `/accounts/${accountId}/sync`);
  const { items: synced = [] } = await waitFor(
    () =>
      json<{ items?: { messageId: string }[] }>("GET", `/mailboxes/${folder.mailboxId}/threads`),
    ({ items: listed = [] }) => listed.length === count,
    { timeoutMs: 60_000, what: `${count} mails in the synced ${path}` },
  );
  return synced.map(({ messageId }) => messageId);
};

interface Erase {
  readonly erased: number;
  readonly confirmation?: string;
  readonly stillArriving?: number;
}

test.describe("An assistant empties Trash", () => {
  const json = tenantJson(PERSON);

  test.afterAll(() => eraseTenant(json, PERSON));

  test("it erases nothing before a confirmation, and then only the mails that were named", async () => {
    test.setTimeout(180_000);
    const token = await assistantToken();
    const { accountId, imapUser } = await connectImapAccount(json, proxied);
    const emptyTrash = async (confirmation?: string): Promise<Erase> => {
      const response = await fetch(new URL("/mcp", baseUrl()), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "empty_trash", arguments: { accountId, confirmation } },
        }),
      });
      const { result } = (await response.json()) as {
        result: { isError?: boolean; content: { text: string }[] };
      };
      const text = result.content[0]?.text ?? "";
      if (result.isError) throw new Error(`empty_trash: ${text}`);
      return JSON.parse(text) as Erase;
    };
    const inTrash = async () => (await listServerSubjects(imapUser, "Trash")).sort();

    const named = ["Named 1", "Named 2", "Named 3"];
    await appendMessages(
      imapUser,
      named.map((subject) => ({ subject })),
      "Trash",
    );
    await appendMessages(imapUser, [{ subject: "Thrown away" }]);
    await syncFolder(json, accountId, "Trash", named.length);
    const thrownAway = await syncFolder(json, accountId, "INBOX", 1);

    const asked = await emptyTrash();
    expect(asked).toMatchObject({ erased: 0, confirmation: expect.any(String) });
    await quiet();
    expect(await inTrash()).toEqual(named);

    // It is on the server before the erase, and the question did not count it.
    await appendMessages(imapUser, [{ subject: "Later" }], "Trash");
    // This one is on its way at the confirmation and in Trash when the erase runs: its move has to
    // connect, is cut off, and keeps the account's one connection until it tries again.
    await proxy("POST", "/cut");
    await quiet();
    const { cuts } = await proxy("POST", "/arm?bytes=1");
    await json("POST", "/messages/delete", { messageIds: thrownAway });
    await waitFor(
      () => proxy("GET", "/state"),
      (state) => state.cuts > cuts,
      { timeoutMs: 20_000, what: "the move to be cut off" },
    );
    expect(await emptyTrash(asked.confirmation)).toMatchObject({
      erased: named.length,
      stillArriving: 1,
    });
    await waitForServerMailbox(imapUser, "Trash", (subjects) => !subjects.includes("Named 1"), {
      what: "the named mails to be erased",
    });
    expect(await inTrash()).toEqual(["Later", "Thrown away"]);

    await syncFolder(json, accountId, "Trash", 2);
    expect(await emptyTrash(asked.confirmation)).toMatchObject({ erased: 0 });
    await quiet();
    expect(await inTrash()).toEqual(["Later", "Thrown away"]);
  });
});
