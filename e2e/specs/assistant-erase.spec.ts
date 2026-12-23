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

const syncTrash = async (json: Json, accountId: string, count: number): Promise<void> => {
  const { items } = await json<{ items: { mailboxId: string; fullPath: string }[] }>(
    "GET",
    `/accounts/${accountId}/mailboxes`,
  );
  const trash = items.find(({ fullPath }) => fullPath === "Trash");
  if (trash === undefined) throw new Error("the account has no Trash");
  await json("POST", `/accounts/${accountId}/sync`);
  await waitFor(
    () => json<{ items?: unknown[] }>("GET", `/mailboxes/${trash.mailboxId}/threads`),
    ({ items: listed = [] }) => listed.length === count,
    { timeoutMs: 60_000, what: `${count} mails in the synced Trash` },
  );
};

interface Erase {
  readonly erased: number;
  readonly confirmation?: string;
}

test.describe("An assistant empties Trash", () => {
  const json = tenantJson(PERSON);

  test.afterAll(() => eraseTenant(json, PERSON));

  test("it erases nothing before a confirmation, and then only the mails that were named", async () => {
    test.setTimeout(180_000);
    const token = await assistantToken();
    const { accountId, imapUser } = await connectImapAccount(json);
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
    await syncTrash(json, accountId, named.length);

    const asked = await emptyTrash();
    expect(asked).toMatchObject({ erased: 0, confirmation: expect.any(String) });
    await quiet();
    expect(await inTrash()).toEqual(named);

    // It is on the server before the erase, and the question did not count it.
    await appendMessages(imapUser, [{ subject: "Later" }], "Trash");
    expect(await emptyTrash(asked.confirmation)).toMatchObject({ erased: named.length });
    await waitForServerMailbox(imapUser, "Trash", (subjects) => subjects.length === 1, {
      what: "only the mail that came later",
    });
    expect(await inTrash()).toEqual(["Later"]);

    await syncTrash(json, accountId, 1);
    expect(await emptyTrash(asked.confirmation)).toMatchObject({ erased: 0 });
    await quiet();
    expect(await inTrash()).toEqual(["Later"]);
  });
});
