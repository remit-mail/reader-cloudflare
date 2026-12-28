import { env as testEnv } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { mailContract } from "../../src/commit";
import { openAppStore } from "../../src/db/client";
import { eraseTenantRows } from "../../src/db/tenant-erase";
import type { Env } from "../../src/env";
import { askObject, newMailJob } from "../../src/mail-port/mail-call";
import type { QueueEnvelope } from "../../src/queue/routing";
import { addMadeUpMails } from "../fixtures/made-up-mails";
import { personWith } from "../fixtures/person";

const env = testEnv as unknown as Env;

const personIn = async (tenantId: string, fanoutIn: "AppWorker" | "JobsWorker") => {
  const person = await personWith(tenantId, fanoutIn);
  const { accountConfigId, api, inObject, jobs } = person;
  const rows = async (table: string, column: string, id: string) =>
    (await env.DB.prepare(`SELECT * FROM "${table}" WHERE "${column}" = ?`).bind(id).all()).results;
  const connect = (name: string) =>
    api("POST", "/accounts", {
      email: `${name}@remit.test`,
      username: `${name}@remit.test`,
      password: "password",
      imapHost: "127.0.0.1",
      imapPort: 1,
      imapTls: false,
      imapStartTls: false,
      smtpEnabled: false,
    });
  return {
    ...person,
    connect,
    /** A mailbox with mail, and a calendar. */
    fill: async (name: string) => {
      const connected = await connect(name);
      expect(connected.ok).toBe(true);
      const { accountId } = await connected.json<{ accountId: string }>();
      await addMadeUpMails(env, tenantId, accountId, 3);
      const calendar = await api("POST", "/calendars", { displayName: name, urlSegment: name });
      expect(calendar.ok).toBe(true);
      jobs.length = 0;
    },
    askRemoval: async () => {
      const asked = await api("DELETE", "/me", { confirmEmail: `${tenantId}@remit.test` });
      expect(asked.status).toBe(202);
    },
    held: async () => ({
      config: await rows("account_config", "account_config_id", accountConfigId),
      accounts: await rows("account", "account_config_id", accountConfigId),
      calendars: await rows("calendar", "account_config_id", accountConfigId),
      keys: await rows("tenant_key", "tenant_id", tenantId),
      mails: await inObject(
        (_, { storage }) =>
          storage.sql
            .exec("SELECT message_id FROM message ORDER BY message_id")
            .toArray() as object[],
      ),
      files: (await env.MAIL.list({ prefix: `accounts/${accountConfigId}/` })).objects.map(
        ({ key }) => key,
      ),
    }),
  };
};

const NOTHING = { config: [], accounts: [], calendars: [], keys: [], mails: [], files: [] };

const WORKERS = ["AppWorker", "JobsWorker"] as const;

it.each(WORKERS)(
  "keeps what came after the removal of an account when its jobs run again, in the %s",
  async (fanoutIn) => {
    const { askRemoval, deliver, fill, held, jobs } = await personIn(`again-${fanoutIn}`, fanoutIn);
    await fill("before");
    await askRemoval();
    const ran: QueueEnvelope[] = [];
    while (jobs.length > 0) {
      const [job] = jobs.splice(0, 1) as [QueueEnvelope];
      expect(await deliver(job)).toBe("Acked");
      ran.push(job);
    }
    expect(ran.map(({ event }) => event.type)).toEqual(["AccountDelete", "FinalizeAccountDelete"]);
    expect(await held()).toEqual(NOTHING);

    await fill("after");
    const after = await held();
    expect(after).toMatchObject({
      config: [{ state: "active" }],
      accounts: [{ email: "after@remit.test" }],
      calendars: expect.arrayContaining([expect.objectContaining({ display_name: "after" })]),
      keys: [expect.anything()],
    });
    expect([after.mails.length, after.files.length]).toEqual([3, 3]);

    for (const job of ran) expect(await deliver(job, 2)).toBe("Acked");
    expect(await held()).toEqual(after);
    expect(jobs).toEqual([]);
  },
);

it.each(WORKERS)(
  "ends the removal of an account that was cut off, and adds no mailbox before that, in the %s",
  async (fanoutIn) => {
    const { askRemoval, connect, deliver, fill, held, inObject, jobs, jobsEnv } = await personIn(
      `cut-off-${fanoutIn}`,
      fanoutIn,
    );
    await fill("before");
    await askRemoval();
    const [first] = jobs.splice(0) as [QueueEnvelope];
    expect(await deliver(first)).toBe("Acked");
    const [last] = jobs.splice(0) as [QueueEnvelope];

    // The rows go before the files, so the first try ends with only the files left.
    const buckets = [
      jobsEnv.MAIL,
      await inObject((stores) => (stores as unknown as { env: Env }).env.MAIL),
    ];
    const lists = buckets.map((bucket) =>
      vi.spyOn(bucket, "list").mockRejectedValue(new Error("cut off")),
    );
    expect(await deliver(last)).toBe("Retried");
    for (const list of lists) list.mockRestore();
    const half = await held();
    expect(half).toMatchObject({ config: [{ state: "deleting" }], accounts: [], mails: [] });
    expect(half.files).toHaveLength(3);
    expect((await connect("too-early")).status).toBe(409);

    expect(await deliver(last, 2)).toBe("Acked");
    expect(await held()).toEqual(NOTHING);
    expect((await connect("after")).ok).toBe(true);
  },
);

it("deletes the sign-in in the request, and a request that failed can be sent again", async () => {
  const tenantId = "sign-in-deleted";
  const { api, fill, inObject, jobs, signInsDeleted } = await personIn(tenantId, "JobsWorker");
  await fill("mine");
  await env.DB.prepare(
    "INSERT INTO mcp_session (id, expires_at, token, updated_at, user_id) VALUES (?1, 0, ?1, 0, ?1)",
  )
    .bind(tenantId)
    .run();
  const ask = () => api("DELETE", "/me", { confirmEmail: `${tenantId}@remit.test` });
  const login = await inObject((stores) => (stores as unknown as { env: Env }).env.LOGIN_OPERATOR);

  const down = vi.spyOn(login, "deletePerson").mockRejectedValue(new Error("no answer"));
  expect((await ask()).status).toBe(500);
  down.mockRestore();
  expect(signInsDeleted).toEqual([]);

  expect((await ask()).status).toBe(202);
  expect(signInsDeleted).toEqual([`${tenantId}@remit.test`]);
  expect(jobs.map(({ event }) => event.type)).toEqual(["AccountDelete", "AccountDelete"]);
  const { results } = await env.DB.prepare("SELECT id FROM mcp_session WHERE user_id = ?")
    .bind(tenantId)
    .all();
  expect(results).toEqual([]);
});

it("empties a mail database only while its account is being deleted", async () => {
  const tenantId = "wiped";
  const { askRemoval, fill, held } = await personIn(tenantId, "JobsWorker");
  const wipe = () =>
    askObject(newMailJob(), () =>
      env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)).wipe({
        tenantId,
        contract: mailContract,
        restore: null,
      }),
    );
  await fill("mine");

  await wipe();
  expect((await held()).mails).toHaveLength(3);

  await askRemoval();
  await wipe();
  expect((await held()).mails).toEqual([]);
});

it("deletes the rows of a tenant only for the removal that marked its account", async () => {
  const tenantId = "marked-again";
  const { accountConfigId, askRemoval, fill, held } = await personIn(tenantId, "JobsWorker");
  await fill("mine");
  await askRemoval();
  const { config, keys } = await held();
  const deletedAt = Number(config[0]?.deleted_at);
  expect(keys).toHaveLength(1);
  const app = openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS);

  await eraseTenantRows(app, tenantId, { accountConfigId, deletedAt: deletedAt - 1 });
  expect((await held()).keys).toEqual(keys);

  await eraseTenantRows(app, tenantId, { accountConfigId, deletedAt });
  expect((await held()).keys).toEqual([]);
});
