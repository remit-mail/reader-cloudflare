import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { SearchIndex, syncStore } from "@remit/drizzle-service";
import { LOST_AFTER_MILLIS } from "@remit/mailbox-service";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { expect, it, vi } from "vitest";
import migrations from "../../migrations/mail/migrations";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { migrateDurableObject } from "../../src/db/durable-migrate";
import type { Env, JobsEnv } from "../../src/env";
import { runJob } from "../../src/jobs/run";
import { tickOverMail } from "../../src/jobs/tick";
import { ringSearchBell, setSearchBell } from "../../src/mail/search-fill";
import type { MailSqlStub } from "../../src/mail-port/mail-call";
import { envelopeOf, type QueueEnvelope } from "../../src/queue/routing";
import { addMadeUpMails } from "../fixtures/made-up-mails";
import { personWith } from "../fixtures/person";
import { accountIn } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

const MAILS = 130;

// One on each page of a fill, the one in the middle with a text.
const CHANGED = ["row-1", "row-60", "row-129"];

const WORKERS = ["AppWorker", "JobsWorker"] as const;

// The schema of the release before the date-ordered index.
const olderRelease = {
  migrations: Object.fromEntries(
    Object.entries(migrations.migrations).filter(
      ([name]) => name < "20261222192045_date_ordered_search",
    ),
  ),
};

/** Mails that share a second three by three, half of them with a text, newer than `after` seconds. */
const addMails = ({ sql }: DurableObjectStorage, accountConfigId: string, mails: number) => {
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, subject, from_name, from_email, created_at, updated_at)
    SELECT 'row-' || i, ?, 'thread' || i, 'message' || i, 'inbox', 0, i, (100 + i / 3) * 1000 + i % 3, 1, 0, 'none', 0, 0, 'uncategorized', 'edition ' || i, iif(i % 2, 'Sender', NULL), 'sender@example.test', 0, 0 FROM n`,
    mails,
    accountConfigId,
  );
  sql.exec(
    `INSERT INTO message_search_text (message_id, text, created_at, updated_at)
    SELECT message_id, 'words of ' || message_id, 0, 0 FROM thread_message WHERE internal_date % 2 = 0`,
  );
};

const ENTRIES = `SELECT rowid / 1048576 AS second, thread_message_id, account_config_id, mailbox_id,
  sent_date, list_id, subject, sender, body FROM thread_message_fts ORDER BY thread_message_id, rowid`;

const place = ({ sql }: DurableObjectStorage) =>
  sql.exec("SELECT state, position, indexed FROM search_fill").one();

/** As a migration does that empties the index. */
const emptyIndex = ({ sql }: DurableObjectStorage) => {
  sql.exec("DELETE FROM thread_message_fts");
  sql.exec("UPDATE search_fill SET state = 'Filling', position = NULL, indexed = 0");
};

type Around = (call: () => ReturnType<MailSqlStub["mailSql"]>) => unknown;

const mailObject = (tenantId: string) => {
  const stub = () => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));
  const accountConfigId = deriveAccountConfigId(tenantId);
  const inStorage = <T>(run: (storage: DurableObjectStorage) => T | Promise<T>): Promise<T> =>
    runInDurableObject(stub(), (_, { storage }) => run(storage));
  const queued: QueueEnvelope[] = [];
  const queue = { send: async (job: QueueEnvelope) => void queued.push(job) };
  const job = envelopeOf(
    { tenantId, correlationId: "fill" },
    { type: "SearchFill", eventId: "fill", timestamp: 0, accountConfigId },
  );
  /** The mail port of this object. `around` stands between a job and the mail object. */
  const portOf = (around: Around) => ({
    idFromName: (name: string) => name,
    get: () => ({
      mailSql: (...call: Parameters<MailSqlStub["mailSql"]>) =>
        around(() => stub().mailSql(...call)),
    }),
  });
  return {
    accountConfigId,
    stub,
    inStorage,
    queued,
    portOf,
    entries: () => inStorage(({ sql }) => sql.exec(ENTRIES).toArray()),
    /** Runs the job in the jobs Worker. */
    fill: (around: Around = (call) => call()) =>
      runJob({ ...env, FANOUT_QUEUE: queue, TENANT_MAIL: portOf(around) } as unknown as JobsEnv, {
        kind: "Queued",
        family: "fanout",
        envelope: job,
        attempt: 1,
      }),
    /** What reader's own index holds for the mail as it is now. */
    entriesOfReader: () =>
      inStorage(async (storage) => {
        const before = storage.sql.exec("SELECT rowid AS id, * FROM thread_message_fts").toArray();
        const mail = syncStore(drizzle(storage), CLOUDFLARE_SQLITE_LIMITS, (work) =>
          storage.transactionSync(work),
        );
        await new SearchIndex(mail.db, mail).rebuild();
        const entries = storage.sql.exec(ENTRIES).toArray();
        storage.sql.exec("DELETE FROM thread_message_fts");
        for (const { id, ...entry } of before) {
          storage.sql.exec(
            `INSERT INTO thread_message_fts (rowid, ${Object.keys(entry).join(", ")}) VALUES (?${", ?".repeat(Object.keys(entry).length)})`,
            id,
            ...Object.values(entry),
          );
        }
        return entries;
      }),
  };
};

it("fills the index over the mail that an older release stored, with the entries that reader writes", async () => {
  const { accountConfigId, entries, entriesOfReader, fill, inStorage, queued, stub } =
    mailObject("older-release");
  await inStorage(async (storage) => {
    await storage.deleteAll();
    await migrateDurableObject(drizzle(storage), olderRelease);
    drizzle(storage).run(sql`
      with recursive n(i) as (select 1 union all select i + 1 from n where i < ${MAILS})
      insert into thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, uid, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, subject, created_at, updated_at)
      select 'row' || i, ${accountConfigId}, 'thread' || i, 'message' || i, 'inbox', i, 0, i, (i / 3) * 1000, 1, 0, 'none', 0, 0, 'uncategorized', 'edition ' || i, 0, 0 from n`);
  });
  await evictDurableObject(stub());

  expect(await fill()).toMatchObject({ outcome: "Acked" });

  expect(await entries()).toHaveLength(MAILS);
  expect(await entries()).toEqual(await entriesOfReader());
  expect(await inStorage(place)).toEqual({ state: "Filled", position: null, indexed: MAILS });
  expect(
    await inStorage(({ sql }) =>
      sql.exec("SELECT 1 FROM sqlite_master WHERE name LIKE 'replaced_%'").toArray(),
    ),
  ).toEqual([]);
  expect(queued).toEqual([]);
});

it("ends complete after a cut at any of its calls, before the call arrives and after it", async () => {
  const { accountConfigId, entries, entriesOfReader, fill, inStorage } = mailObject("cut-off");
  await inStorage((storage) => {
    emptyIndex(storage);
    addMails(storage, accountConfigId, MAILS);
  });
  const { mailCalls } = await fill();
  const whole = await entries();
  expect(whole).toHaveLength(MAILS);
  expect(whole).toEqual(await entriesOfReader());
  expect(mailCalls).toBeGreaterThan(9);

  for (let cut = 1; cut <= mailCalls; cut += 1) {
    for (const arrives of [false, true]) {
      await inStorage(emptyIndex);
      let calls = 0;
      const stopped = await fill(async (call) => {
        calls += 1;
        if (calls < cut) return call();
        if (calls === cut && arrives) await call();
        throw new Error("cut off");
      });
      expect(stopped).toMatchObject({ outcome: "Retried" });
      expect(await fill()).toMatchObject({ outcome: "Acked" });
      expect(await entries()).toEqual(whole);
      expect(await inStorage(place)).toMatchObject({ state: "Filled", indexed: MAILS });
    }
  }
}, 60_000);

it("keeps a move and a new text that come between any two of its calls", async () => {
  const { accountConfigId, entries, entriesOfReader, fill, inStorage, stub } =
    mailObject("changes-meanwhile");
  await inStorage((storage) => {
    emptyIndex(storage);
    addMails(storage, accountConfigId, MAILS);
  });
  // The way reader changes a mail: the rows first, and then its entry.
  const change = (moment: number) =>
    runInDurableObject(stub(), async (object, { storage }) => {
      const { threadMessage } = (
        object as unknown as {
          mail: { threadMessage: { update(...change: unknown[]): Promise<unknown> } };
        }
      ).mail;
      for (const id of CHANGED) {
        storage.sql.exec(
          `INSERT INTO message_search_text (message_id, text, created_at, updated_at)
          SELECT message_id, ?1, 0, 0 FROM thread_message WHERE thread_message_id = ?2
          ON CONFLICT DO UPDATE SET text = ?1`,
          `text ${moment}`,
          id,
        );
        await threadMessage.update(accountConfigId, id, { mailboxId: `folder-${moment}` });
      }
    });
  const { mailCalls } = await fill();

  // One change for each fill, because a later one would repair what it lost.
  for (let moment = 1; moment <= mailCalls; moment += 1) {
    await inStorage(emptyIndex);
    let calls = 0;
    const filled = await fill(async (call) => {
      calls += 1;
      if (calls === moment) await change(moment);
      return call();
    });
    expect(filled).toMatchObject({ outcome: "Acked" });
    expect(await entries()).toHaveLength(MAILS);
    expect(await entries()).toEqual(await entriesOfReader());
  }
}, 60_000);

it("ends complete when two runs fill the index side by side", async () => {
  const { accountConfigId, entries, entriesOfReader, fill, inStorage } = mailObject("two-runs");
  await inStorage((storage) => {
    emptyIndex(storage);
    addMails(storage, accountConfigId, MAILS);
  });

  expect(await Promise.all([fill(), fill()])).toMatchObject([
    { outcome: "Acked" },
    { outcome: "Acked" },
  ]);

  expect(await entries()).toEqual(await entriesOfReader());
  expect(await inStorage(place)).toEqual({ state: "Filled", position: null, indexed: MAILS });
});

const personWithOldMail = async (tenantId: string, worker: (typeof WORKERS)[number]) => {
  const person = await personWith(tenantId, worker);
  const { accountConfigId, api, inObject, jobs } = person;
  expect((await api("GET", "/config")).status).toBe(200);
  const accountId = await inObject(({ mail }) => accountIn(mail, accountConfigId));
  // Of the first milliseconds of 1970, so a fill comes to them last.
  const oldest = await addMadeUpMails(env, tenantId, accountId, 3);
  return {
    ...person,
    askMove: async (): Promise<QueueEnvelope> => {
      jobs.length = 0;
      const asked = await api("POST", `/accounts/${accountId}/organize`, {
        matchOperator: "And",
        literalClauses: [{ field: "Subject", value: oldest.subject }],
        actionLabelId: "None",
        actionMailboxId: oldest.emptyFolderId,
      });
      expect(asked.status).toBe(202);
      return jobs.splice(0)[0] as QueueEnvelope;
    },
    moved: () =>
      inObject(
        (_, { storage }) =>
          storage.sql
            .exec(
              "SELECT count(*) AS mails FROM thread_message WHERE mailbox_id = ?",
              oldest.emptyFolderId,
            )
            .one().mails,
      ),
  };
};

it.each(WORKERS)(
  "moves the oldest mail too when a bulk move comes during a fill, in the %s",
  async (worker) => {
    const { accountConfigId, askMove, deliver, inObject, jobs, moved } = await personWithOldMail(
      `move-in-fill-${worker}`,
      worker,
    );
    // One run fills 100 pages of 50 mails, so this takes two.
    await inObject((_, { storage }) => {
      addMails(storage, accountConfigId, 5_010);
      emptyIndex(storage);
    });
    const move = await askMove();

    let running = true;
    const delivered = deliver(move).finally(() => {
      running = false;
    });
    const seen = new Set<unknown>();
    while (running) seen.add(await inObject((_, { storage }) => place(storage).indexed));
    expect(await delivered).toBe("Acked");
    // Requests get in between two pages, not only before the run and after it.
    expect(seen.size).toBeGreaterThan(2);
    expect(jobs.splice(0)).toEqual([move]);
    expect(await inObject((_, { storage }) => place(storage))).toMatchObject({
      state: "Filling",
      indexed: 5_000,
    });
    expect(await moved()).toBe(0);

    expect(await deliver(move)).toBe("Acked");
    expect(await inObject((_, { storage }) => place(storage))).toMatchObject({ state: "Filled" });
    expect(await moved()).toBe(3);
  },
  60_000,
);

it.each(["Tick", "Fill"] as const)(
  "keeps the entries right when a whole %s comes between any two calls of the other",
  async (inner) => {
    const tenantId = `tick-beside-fill-${inner}`;
    const { askMove, deliver, inObject, jobsEnv, moved } = await personWithOldMail(
      tenantId,
      "JobsWorker",
    );
    const { entries, entriesOfReader, fill, portOf } = mailObject(tenantId);
    const tick = (around: Around = (call) => call()) =>
      tickOverMail(
        { ...jobsEnv, TENANT_MAIL: portOf(around) } as unknown as JobsEnv,
        tenantId,
        Date.now() + LOST_AFTER_MILLIS + 1_000,
        { seen: undefined },
      );
    const [outer, other] = inner === "Tick" ? [fill, tick] : [tick, fill];

    let calls = 0;
    for (let moment = 1; moment <= calls + 1; moment += 1) {
      // The jobs of this move get lost, so the tick puts its mails back.
      expect(await deliver(await askMove())).toBe("Acked");
      expect(await moved()).toBe(3);
      await inObject((_, { storage }) => emptyIndex(storage));
      calls = 0;
      await outer(async (call) => {
        calls += 1;
        if (calls === moment) await other();
        return call();
      });
      if (calls < moment) await other();

      expect(await moved()).toBe(0);
      expect(await inObject((_, { storage }) => place(storage))).toMatchObject({ state: "Filled" });
      expect(await entries()).toHaveLength(3);
      expect(await entries()).toEqual(await entriesOfReader());
    }
    expect(calls).toBeGreaterThan(4);
  },
  60_000,
);

it("does a bulk move on its next try when the first was cut off in the fill", async () => {
  const { askMove, inObject, jobsEnv, moved } = await personWithOldMail(
    "move-cut-off",
    "JobsWorker",
  );
  await inObject((_, { storage }) => emptyIndex(storage));
  const move = await askMove();
  const handed = { kind: "Queued", family: "fanout", envelope: move } as const;
  let calls = 0;
  const cutOff = {
    ...jobsEnv,
    TENANT_MAIL: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        mailSql: (...call: Parameters<MailSqlStub["mailSql"]>) => {
          calls += 1;
          if (calls > 4) throw new Error("cut off");
          return env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(name)).mailSql(...call);
        },
      }),
    },
  } as unknown as JobsEnv;

  expect(await runJob(cutOff, { ...handed, attempt: 1 })).toMatchObject({ outcome: "Retried" });
  expect(await moved()).toBe(0);
  expect(await runJob(jobsEnv, { ...handed, attempt: 2 })).toMatchObject({ outcome: "Acked" });
  expect(await moved()).toBe(3);
});

it("rings the bell until the index is full, and hands over what the release before kept", async () => {
  const { accountConfigId, fill, inStorage, stub } = mailObject("bell");
  const kept = envelopeOf(
    { tenantId: "bell", correlationId: "kept" },
    { type: "OrganizeJob", accountConfigId, organizeJobId: "kept" },
  );
  const bell = expect.objectContaining({
    tenantId: "bell",
    event: expect.objectContaining({ type: "SearchFill", accountConfigId }),
  });
  const leaveAsBefore = ({ kv }: DurableObjectStorage) => {
    kv.put("searchFill", { layout: "date-ordered", state: "Filled" });
    kv.put("searchFillWaitingJobs", [kept]);
  };
  const left = () => inStorage(({ kv }) => [kv.get("searchFill"), kv.get("searchFillWaitingJobs")]);
  /** Whether a start sets the alarm. The object's own alarm stays out of it. */
  const isSet = () =>
    inStorage(async ({ kv, sql }) => {
      const setAlarm = vi.fn();
      const storage = { kv, sql, getAlarm: async () => null, setAlarm };
      await setSearchBell(storage as unknown as DurableObjectStorage);
      return setAlarm.mock.calls.length === 1;
    });
  const ring = (sendBatch: (batch: { body: QueueEnvelope }[]) => Promise<void>) =>
    runInDurableObject(stub(), (_, state) =>
      ringSearchBell(state, { sendBatch } as unknown as Queue<QueueEnvelope>),
    );
  // The object itself, from its start to its alarm. No other alarm comes after it.
  await inStorage(leaveAsBefore);
  await evictDurableObject(stub());
  await vi.waitFor(async () => expect(await left()).toEqual([undefined, undefined]));
  await inStorage((storage) => {
    emptyIndex(storage);
    leaveAsBefore(storage);
  });

  expect(await isSet()).toBe(true);
  const refused = ring(async () => {
    throw new Error("the queue is down");
  });
  await expect(refused).rejects.toThrow("the queue is down");
  expect(await left()).toEqual([undefined, [kept]]);

  const rung: QueueEnvelope[] = [];
  await ring(async (batch) => void rung.push(...batch.map(({ body }) => body)));
  expect(rung).toEqual([bell, kept]);
  expect(await left()).toEqual([undefined, undefined]);
  expect(await isSet()).toBe(true);

  expect(await fill()).toMatchObject({ outcome: "Acked" });
  expect(await isSet()).toBe(false);
});
