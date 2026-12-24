import { expect, test } from "@playwright/test";
import { z } from "zod";
import { waitFor } from "../.reader/packages/e2e/src/api.js";
import { appendMessages } from "../.reader/packages/e2e/src/imap.js";
import { deadLettersOf, queueConsumesOf } from "./local-store.js";
import {
  baseUrl,
  connectImapAccount,
  eraseTenant,
  mintIdentity,
  plainTextUrlOf,
  tenantJson,
  tenantRequest,
} from "./tenant.js";

const IDENTITY = mintIdentity("open-during-job");
const json = tenantJson(IDENTITY);
const request = tenantRequest(IDENTITY);

// What a body job sends to fetch whole messages.
const FETCH_BODIES = "BODY.PEEK[]";
const OPEN_WITHIN_MS = 15_000;

const requiredPort = (name: string): number => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is not set; run \`npm run e2e\``);
  return Number(value);
};

const proxied = { host: "127.0.0.1", port: requiredPort("E2E_FAULT_IMAP_PORT") };
const control = `http://127.0.0.1:${requiredPort("E2E_FAULT_CONTROL_PORT")}`;

const proxyStateSchema = z.object({ held: z.boolean() });

const proxy = async (method: string, path: string): Promise<z.infer<typeof proxyStateSchema>> => {
  const response = await fetch(`${control}${path}`, { method });
  if (!response.ok) throw new Error(`${method} ${path} failed: ${response.status}`);
  return proxyStateSchema.parse(await response.json());
};

interface ListedThread {
  readonly messageId: string;
  readonly subject?: string;
}

const inboxOf = async (accountId: string): Promise<string> => {
  const { items } = await json<{ items?: { mailboxId: string; fullPath: string }[] }>(
    "GET",
    `/accounts/${accountId}/mailboxes`,
  );
  const inbox = items?.find((mailbox) => mailbox.fullPath === "INBOX");
  if (inbox === undefined) throw new Error("the account has no INBOX");
  return inbox.mailboxId;
};

test.describe("open an email while a job holds the account's connection", () => {
  test.afterAll(async () => {
    await proxy("POST", "/release");
    await eraseTenant(json, IDENTITY);
  });

  test("a missing body arrives without waiting for the job", async () => {
    test.setTimeout(240_000);
    const { accountId, imapUser } = await connectImapAccount(json, proxied);
    await waitFor(
      () => json<{ syncPhase?: string }>("GET", `/accounts/${accountId}/sync/status`),
      ({ syncPhase }) => syncPhase === "complete",
      { timeoutMs: 90_000, what: "the onboarding sync to complete" },
    );
    const inboxId = await inboxOf(accountId);
    const subject = `Held ${Date.now()}`;
    const body = `The body of ${subject}`;
    await appendMessages(imapUser, [{ subject, body }]);

    const heldFrom = Date.now();
    await proxy("POST", `/hold?${new URLSearchParams({ on: FETCH_BODIES })}`);
    await json("POST", `/accounts/${accountId}/sync`);
    await waitFor(
      () => proxy("GET", "/state"),
      ({ held }) => held,
      { timeoutMs: 60_000, what: "the body job to hold the connection" },
    );

    const { items } = await json<{ items?: ListedThread[] }>(
      "GET",
      `/mailboxes/${inboxId}/threads`,
    );
    const messageId = items?.find((thread) => thread.subject === subject)?.messageId;
    if (messageId === undefined) throw new Error("the new mail is not listed");

    const asked = Date.now();
    const opened = await Promise.race([
      request("GET", `/messages/${messageId}`),
      new Promise<undefined>((late) => setTimeout(late, OPEN_WITHIN_MS)),
    ]);
    console.log(`open-during-job: answered in ${Date.now() - asked}ms`);
    if (opened === undefined) throw new Error("the open waited for the job");
    expect(opened.status).toBe(200);
    const content = await fetch(new URL(plainTextUrlOf(await opened.json()), baseUrl()), {
      headers: { "x-dev-identity": IDENTITY },
    });
    expect(content.status).toBe(200);
    expect(await content.text()).toContain(body);

    const bodyJobs = () =>
      queueConsumesOf(IDENTITY, heldFrom).filter(({ type }) => type === "SYNC_MESSAGE_BODY");
    expect((await proxy("GET", "/state")).held).toBe(true);
    expect(bodyJobs()).toEqual([]);

    await proxy("POST", "/release");
    const [job] = await waitFor(
      async () => bodyJobs(),
      (jobs) => jobs.length > 0,
      {
        timeoutMs: 60_000,
        what: "the held body job to finish",
      },
    );
    expect(job?.outcome).toBe("Acked");
    expect(deadLettersOf(IDENTITY)).toEqual([]);
  });
});
