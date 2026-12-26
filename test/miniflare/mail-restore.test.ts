import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { RemitClient } from "@remit/backend/client";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import { buildOutboxAttachmentPrefix, UPLOAD_ROUTE_PREFIX } from "@remit/storage-service";
import { expect, inject, it, vi } from "vitest";
import type { Env } from "../../src/env";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { findMailPoints, restoreMail } from "../../src/mail-restore";
import type { MailPoint } from "../../src/operator-settings-contract";
import { attemptsOn, type QueueEnvelope } from "../../src/queue/routing";
import { tenantOfEmail } from "../../src/tenant-email";
import { personWith } from "../fixtures/person";
import { remember } from "../fixtures/point-in-time";
import { ORIGIN, signIn, workerWith } from "../fixtures/sign-in";

const env = testEnv as unknown as Env;
const { smtpPort, control } = inject("mailServers").mailRestore;

const mailServer = async (method: "GET" | "POST", path = "/"): Promise<{ mails: number }> =>
  (await fetch(`${control}${path}`, { method })).json();

const mailsSent = async (): Promise<number> => (await mailServer("GET")).mails;

const DEAD_LETTERS = "dlq";

const outboxRows = ({ sql }: DurableObjectStorage): number =>
  Number(sql.exec("SELECT count(*) AS n FROM outbox_message").one().n);

/** What the app shows as "May have been sent". */
const MAY_HAVE_BEEN_SENT = {
  status: "unfiled",
  lastError: expect.stringContaining("It may have been sent since"),
};

interface OutboxMail {
  readonly status: string;
  readonly lastError?: string;
  readonly sentAt?: number;
}

/** Someone with a mailbox, whose send jobs wait until the test delivers them. */
const person = async (tenantId: string) => {
  const signedIn = await personWith(tenantId);
  const inObject = <T>(
    work: (mail: TenantRepositories, state: DurableObjectState) => T | Promise<T>,
  ): Promise<T> => signedIn.inObject(({ mail }, state) => work(mail, state));
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    // A restore starts the object again, without the queues of the test.
    await inObject(() => {});
    const response = await signedIn.api(method, path, body);
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${text}`);
    return JSON.parse(text || "null");
  };

  await mailServer("POST", "/reset");
  await mailServer("POST", "/answer");
  const connect = (email: string) =>
    api<{ accountId: string }>("POST", "/accounts", {
      email,
      username: email,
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
  const { accountId } = await connect(`${tenantId}@remit.test`);

  const write = async (sendImmediately: boolean): Promise<string> => {
    const { outboxMessageId } = await api<{ outboxMessageId: string }>("POST", "/outbox", {
      accountId,
      toAddresses: ["recipient@remit.test"],
      subject: "Once",
      textBody: "This mail arrives once.",
      sendImmediately,
    });
    return outboxMessageId;
  };

  return {
    tenantId,
    accountId,
    jobs: signedIn.jobs,
    api,
    connect,
    inObject,
    deliver: signedIn.deliver,
    jobOf: (outboxMessageId: string): QueueEnvelope => {
      const job = signedIn.jobs.findLast(
        ({ event }) => event.type === "SEND_MESSAGE" && event.outboxMessageId === outboxMessageId,
      );
      if (job === undefined) throw new Error("the send was not queued");
      return job;
    },
    writeDraft: () => write(false),
    writeAndSend: () => write(true),
    send: (id: string) => api("POST", `/outbox/${id}/send`),
    mail: (id: string) => api<OutboxMail>("GET", `/outbox/${id}`),
    remember: () => inObject((_, state) => remember(state)),
    restore: async (point: string) => {
      const restored = await restoreMail(env, tenantId, point);
      if (!restored.ok) throw new Error(restored.message);
      return restored;
    },
  };
};

const everyTick = (tenantId: string) =>
  env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)).schedulerTick(
    tenantId,
    Date.now() + 60 * 60_000,
    "tick",
  );

it("does not send again what waited at that point and went out since", async () => {
  const owner = await person("waited");
  const id = await owner.writeAndSend();
  const point = await owner.remember();
  const job = owner.jobOf(id);
  expect(await owner.deliver(job)).toBe("Acked");
  expect(await owner.mail(id)).toMatchObject({ status: "sent" });
  expect(await mailsSent()).toBe(1);

  expect(await owner.restore(point)).toMatchObject({ stoppedMails: 1 });

  const stopped = await owner.mail(id);
  expect(stopped).toMatchObject(MAY_HAVE_BEEN_SENT);
  expect(stopped.sentAt).toBeUndefined();
  await everyTick(owner.tenantId);
  await owner.inObject((_, { storage }) => storage.setAlarm(Date.now()));
  for (let attempt = 1; attempt <= attemptsOn("smtp"); attempt += 1) {
    expect(await owner.deliver(job, attempt)).toBe("Acked");
  }
  expect(await owner.mail(id)).toMatchObject(MAY_HAVE_BEEN_SENT);
  expect(await mailsSent()).toBe(1);
});

it("does not send again what waited for a password at that point, when a password is saved later", async () => {
  const owner = await person("password");
  const savePassword = () =>
    owner.api("PATCH", `/accounts/${owner.accountId}`, { password: "password" });
  await owner.inObject(({ account }) => account.update(owner.accountId, {}, ["passwordHash"]));
  const id = await owner.writeAndSend();
  await owner.deliver(owner.jobOf(id));
  expect(await owner.mail(id)).toMatchObject({ status: "blocked" });
  const point = await owner.remember();
  await savePassword();
  await owner.deliver(owner.jobOf(id));
  expect(await mailsSent()).toBe(1);

  expect(await owner.restore(point)).toMatchObject({ stoppedMails: 1 });

  await savePassword();
  await owner.deliver(owner.jobOf(id));
  expect(await owner.mail(id)).toMatchObject(MAY_HAVE_BEEN_SENT);
  expect(await mailsSent()).toBe(1);
});

it("stops every mail but those that are finished or in the person's hands, also in a state it doesn't know", async () => {
  const owner = await person("every-state");
  const after = {
    draft: "draft",
    failed: "failed",
    sent: "sent",
    unfiled: "unfiled",
    queued: "unfiled",
    sending: "unfiled",
    blocked: "unfiled",
    "a state of a later version": "unfiled",
  };
  const ids = new Map<string, string>();
  for (const status of Object.keys(after)) {
    const id = await owner.writeDraft();
    ids.set(status, id);
    await owner.inObject((_, { storage }) =>
      storage.sql.exec(
        "UPDATE outbox_message SET status = ? WHERE outbox_message_id = ?",
        status,
        id,
      ),
    );
  }

  expect(await owner.restore(await owner.remember())).toMatchObject({ stoppedMails: 4 });

  const found: Record<string, string> = {};
  for (const [status, id] of ids) found[status] = (await owner.mail(id)).status;
  expect(found).toEqual(after);
  const unmarked = await owner.inObject((_, { storage }) =>
    storage.sql
      .exec("SELECT status FROM outbox_message WHERE may_have_arrived_at IS NOT created_at")
      .toArray(),
  );
  expect(unmarked).toEqual([]);
});

it("mails no guest again when their mail comes back as not sent and the event is saved or deleted", async () => {
  const owner = await person("guest");
  const { calendarId } = await owner.api<{ calendarId: string }>("POST", "/calendars", {
    displayName: "Own",
    urlSegment: "own",
  });
  const {
    calendarObjectId,
    sends: [{ outboxMessageId: id } = { outboxMessageId: "" }],
  } = await owner.api<{ calendarObjectId: string; sends: { outboxMessageId: string }[] }>(
    "POST",
    "/calendar-events",
    {
      calendarId,
      summary: "Lunch",
      start: "2027-01-05T12:00:00Z",
      end: "2027-01-05T13:00:00Z",
      attendees: [{ email: "recipient@remit.test", displayName: "" }],
    },
  );
  const event = `/calendar-events/${calendarObjectId}?calendarId=${calendarId}`;
  await owner.inObject((_, { storage }) =>
    storage.sql.exec("UPDATE outbox_message SET status = 'failed' WHERE outbox_message_id = ?", id),
  );
  const point = await owner.remember();
  await owner.api("PATCH", event, { summary: "Lunch" });
  expect(await owner.deliver(owner.jobOf(id))).toBe("Acked");
  expect(await mailsSent()).toBe(1);

  await owner.restore(point);

  const { sends } = await owner.api<{ sends: unknown[] }>("PATCH", event, { summary: "Lunch" });
  expect(sends).toEqual([]);
  expect(await owner.mail(id)).toMatchObject(MAY_HAVE_BEEN_SENT);
  await owner.api("DELETE", event);
  expect(await owner.mail(id)).toMatchObject(MAY_HAVE_BEEN_SENT);
});

it.each(["draft", "queued", "sending"] as const)(
  "drops a job from before the restore for a mail that comes back as %s, also before anybody checked it",
  async (status) => {
    const owner = await person(`job-${status}`);
    const id = await owner.writeDraft();
    await owner.inObject(({ outboxMessage }) =>
      outboxMessage.update(deriveAccountConfigId(owner.tenantId), id, { status }),
    );
    const point = await owner.remember();
    await owner.inObject(({ outboxMessage }) =>
      outboxMessage.update(deriveAccountConfigId(owner.tenantId), id, { status: "draft" }),
    );
    await owner.send(id);
    const job = owner.jobOf(id);
    expect(await owner.deliver(job)).toBe("Acked");
    expect(await mailsSent()).toBe(1);

    // The object goes back by itself: armed, and the operator's call never came further.
    const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
    await stub.armRestore(owner.tenantId, point);
    await stub.restart().catch(() => {});

    expect(await owner.deliver(job, 2)).toBe("Acked");
    expect(await mailsSent()).toBe(1);
    expect(await owner.mail(id)).toMatchObject(
      status === "draft" ? { status: "draft" } : MAY_HAVE_BEEN_SENT,
    );
  },
);

it("never says that a mail was not sent because its job from before the restore was given up", async () => {
  const owner = await person("given-up");
  const id = await owner.writeAndSend();
  const point = await owner.remember();
  const job = owner.jobOf(id);
  await owner.deliver(job);
  const stub = () => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
  const { attempt } = await stub().armRestore(owner.tenantId, point);
  await stub()
    .restart()
    .catch(() => {});

  expect(await owner.deliver(job, 1, DEAD_LETTERS)).toBe("Acked");
  await stub().checkRestore(owner.tenantId, attempt, Date.now());

  expect(await owner.mail(id)).toMatchObject(MAY_HAVE_BEEN_SENT);
  // Sent again by the person: the old job must not settle that send either.
  await owner.send(id);
  expect(await owner.deliver(job, 1, DEAD_LETTERS)).toBe("Acked");
  expect(await owner.deliver(owner.jobOf(id))).toBe("Acked");
  expect(await owner.mail(id)).toMatchObject({ status: "sent" });
  expect(await mailsSent()).toBe(2);
});

it("leaves a stopped mail as it is when the job for its copy in Sent is from before the restore", async () => {
  const owner = await person("old-filing");
  const id = await owner.writeAndSend();
  await owner.deliver(owner.jobOf(id));
  const filing = owner.jobs.find(({ event }) => event.type === "APPEND_SENT_MESSAGE");
  if (filing === undefined) throw new Error("the copy for Sent was not queued");
  await owner.inObject((_, { storage }) =>
    storage.sql.exec(
      "UPDATE outbox_message SET status = 'sending', sent_at = NULL, updated_at = claimed_at",
    ),
  );
  expect(await owner.restore(await owner.remember())).toMatchObject({ stoppedMails: 1 });

  expect(await owner.deliver(filing, 1, DEAD_LETTERS)).toBe("Acked");

  const stopped = await owner.mail(id);
  expect(stopped).toMatchObject(MAY_HAVE_BEEN_SENT);
  expect(stopped.sentAt).toBeUndefined();
});

it("does not let the last try of an old job fail a mail that the person sent again", async () => {
  const owner = await person("last-try");
  const id = await owner.writeAndSend();
  const point = await owner.remember();
  const old = owner.jobOf(id);
  expect(await owner.deliver(old)).toBe("Acked");
  await owner.restore(point);
  await owner.send(id);

  await mailServer("POST", "/refuse");
  expect(await owner.deliver(old, attemptsOn("smtp"))).toBe("Acked");
  await mailServer("POST", "/reset");
  await mailServer("POST", "/answer");
  expect(await owner.deliver(owner.jobOf(id))).toBe("Acked");

  expect(await owner.mail(id)).toMatchObject({ status: "sent" });
  expect(await mailsSent()).toBe(1);
});

it("does not send again when the restart cuts off a send that the server took", async () => {
  const owner = await person("cut-off");
  await mailServer("POST", "/reset");
  const id = await owner.writeDraft();
  const point = await owner.remember();
  await owner.send(id);
  const job = owner.jobOf(id);
  const cutOff = owner.deliver(job);
  await vi.waitFor(async () => expect(await mailsSent()).toBe(1));

  await owner.restore(point);

  expect(await cutOff).toBe("Retried");
  await mailServer("POST", "/answer");
  expect(await owner.deliver(job, 2)).toBe("Acked");
  expect(await mailsSent()).toBe(1);
  expect(await owner.mail(id)).toMatchObject({ status: "draft" });
});

it("sends what the person sends after the restore, and drops it once that is undone", async () => {
  const owner = await person("undone");
  const waited = await owner.writeAndSend();
  const point = await owner.remember();
  await owner.deliver(owner.jobOf(waited));
  const { undoBookmark } = await owner.restore(point);

  await owner.send(waited);
  const again = owner.jobOf(waited);
  expect(await owner.deliver(again)).toBe("Acked");
  expect(await owner.mail(waited)).toMatchObject({ status: "sent" });
  expect(await mailsSent()).toBe(2);
  const later = await owner.writeAndSend();

  expect(await owner.restore(undoBookmark)).toMatchObject({ stoppedMails: 0 });

  expect(await owner.mail(waited)).toMatchObject({ status: "sent" });
  await expect(owner.mail(later)).rejects.toThrow("not_found");
  for (const job of [again, owner.jobOf(later)]) expect(await owner.deliver(job)).toBe("Acked");
  expect(await mailsSent()).toBe(2);
});

it("sends what the person sends after the database went back, also before anybody checked it", async () => {
  const owner = await person("unchecked");
  const draft = await owner.writeDraft();
  const point = await owner.remember();
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
  await stub.armRestore(owner.tenantId, point);
  await stub.restart().catch(() => {});

  await owner.send(draft);
  const written = await owner.writeAndSend();

  for (const id of [draft, written]) {
    expect(await owner.deliver(owner.jobOf(id))).toBe("Acked");
    expect(await owner.mail(id)).toMatchObject({ status: "sent" });
  }
  expect(await mailsSent()).toBe(2);
});

/** Someone who is also signed in to the remit command line. */
const commandLineOf = async (email: string) => {
  const { token } = await signIn(email, "/mcp/api", MCP_SCOPES);
  const tenantId = await tenantOfEmail(env.DB, email);
  if (tenantId === undefined) throw new Error(`the sign-in of ${email} recorded nobody`);
  const owner = await person(tenantId);
  const serve = workerWith();
  const call = async (method: string, path: string): Promise<Response> => {
    // It only starts the object, so the command line is still the first to ask it something.
    await owner.inObject(() => {});
    return serve(
      new Request(`${ORIGIN}/mcp/api${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      }),
    );
  };
  /** Goes back without the operator's check, which would settle the restore first. */
  const goBack = async (point: string) => {
    const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
    await stub.armRestore(owner.tenantId, point);
    await stub.restart().catch(() => {});
  };
  return { ...owner, call, goBack };
};

it("tells the command line, when it asks first after a restore, that a waiting mail may have been sent", async () => {
  const owner = await commandLineOf("command-line-waited@remit.test");
  const id = await owner.writeAndSend();
  const point = await owner.remember();
  const job = owner.jobOf(id);
  expect(await owner.deliver(job)).toBe("Acked");
  expect(await mailsSent()).toBe(1);
  await owner.goBack(point);

  const answer = await owner.call("GET", `/outbox/${id}`);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject(MAY_HAVE_BEEN_SENT);

  expect(await owner.deliver(job, 2)).toBe("Acked");
  expect(await owner.deliver(job, 1, DEAD_LETTERS)).toBe("Acked");
  expect(await owner.mail(id)).toMatchObject(MAY_HAVE_BEEN_SENT);
  expect(await mailsSent()).toBe(1);
});

it("leaves a draft to the person when the command line sends it as its first call after a restore", async () => {
  const owner = await commandLineOf("command-line-first@remit.test");
  const id = await owner.writeDraft();
  await owner.goBack(await owner.remember());

  expect((await owner.call("POST", `/outbox/${id}/send`)).status).toBe(409);
  expect(await owner.mail(id)).toMatchObject({ status: "draft" });

  await owner.send(id);
  expect(await owner.deliver(owner.jobOf(id))).toBe("Acked");
  expect(await owner.mail(id)).toMatchObject({ status: "sent" });
  expect(await mailsSent()).toBe(1);
});

it.each(["smtp", DEAD_LETTERS])(
  "knows that it went back, also when a second restore is armed before anybody checked the first: %s",
  async (queue) => {
    const owner = await person(`second-${queue}`);
    const id = await owner.writeAndSend();
    const point = await owner.remember();
    const job = owner.jobOf(id);
    expect(await owner.deliver(job)).toBe("Acked");
    const stub = () => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
    await stub().armRestore(owner.tenantId, point);
    await stub()
      .restart()
      .catch(() => {});

    await stub().armRestore(owner.tenantId, point);

    expect(await owner.deliver(job, 1, queue)).toBe("Acked");
    expect(await mailsSent()).toBe(1);
    expect(await owner.mail(id)).toMatchObject(MAY_HAVE_BEEN_SENT);
  },
);

it("stores nothing when it cannot check at its start, and does not ask again once it has", async () => {
  const owner = await person("no-answer");
  const bucket = env.MAIL;
  const down = { get: () => Promise.reject(new Error("R2 is down")) };
  const answers = (mail: object) =>
    runInDurableObject(
      env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId)),
      (object: TenantMail) =>
        void Object.assign((object as unknown as { env: object }).env, { MAIL: mail }),
    );
  await env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId))
    .restart()
    .catch(() => {});

  await answers(down);
  await expect(owner.writeAndSend()).rejects.toThrow();
  expect(await owner.inObject((_, { storage }) => outboxRows(storage))).toBe(0);

  await answers(bucket);
  await owner.writeDraft();
  await answers(down);
  const id = await owner.writeAndSend();
  expect(await owner.deliver(owner.jobOf(id))).toBe("Acked");
  expect(await owner.mail(id)).toMatchObject({ status: "sent" });
});

it("gives the undo bookmark when a restore did not finish, because it can still happen", async () => {
  const owner = await person("unfinished");
  const before = await owner.writeDraft();
  const point = await owner.remember();
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
  const withStub = (calls: object) =>
    ({
      TENANT_MAIL: {
        idFromName: () => owner.tenantId,
        get: () => ({
          armRestore: (...args: Parameters<typeof stub.armRestore>) => stub.armRestore(...args),
          checkRestore: (...args: Parameters<typeof stub.checkRestore>) =>
            stub.checkRestore(...args),
          restart: async () => {},
          ...calls,
        }),
      },
    }) as unknown as Env;

  const unfinished = await restoreMail(withStub({}), owner.tenantId, point);
  expect(unfinished).toMatchObject({
    ok: false,
    armed: true,
    message: expect.stringMatching(/can still go back by itself[\s\S]*\d{8}-0{8}-0{8}-0{32}/),
  });
  const unknown = await restoreMail(
    withStub({ checkRestore: () => Promise.reject(new Error("R2 is down")) }),
    owner.tenantId,
    point,
  );
  expect(unknown).toMatchObject({
    ok: false,
    armed: true,
    message: expect.stringMatching(/may be back already[\s\S]*\d{8}-0{8}-0{8}-0{32}/),
  });
  expect(unknown).not.toMatchObject({ message: expect.stringContaining("right away") });

  const after = await owner.writeDraft();
  await stub.restart().catch(() => {});
  expect(await owner.mail(before)).toMatchObject({ status: "draft" });
  await expect(owner.mail(after)).rejects.toThrow("not_found");
});

it("leaves a mail alone while a restore is armed but has not happened", async () => {
  const owner = await person("armed");
  const id = await owner.writeAndSend();
  const point = await owner.remember();
  await env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId)).armRestore(
    owner.tenantId,
    point,
  );

  expect(await owner.deliver(owner.jobOf(id))).toBe("Acked");

  expect(await owner.mail(id)).toMatchObject({ status: "sent" });
  expect(await mailsSent()).toBe(1);
});

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

it("finds the points on both sides of a time, and goes back to an exact bookmark", async () => {
  const owner = await person("points");
  const now = Date.now();
  const pointAt = (minutesAgo: number) =>
    owner.inObject((_, state) => remember(state, now - minutesAgo * MINUTE_MS));
  const around = async (minutesAgo: number) => {
    const time = new Date(now - minutesAgo * MINUTE_MS).toISOString();
    const found = await findMailPoints(env, owner.tenantId, time);
    if (!found.ok) throw new Error(found.message);
    return found;
  };
  // Cloudflare gives a point without its time, so its time is known to the second.
  const isAt = (point: MailPoint | undefined, bookmark: string, minutesAgo: number) => {
    expect(point?.bookmark).toBe(bookmark);
    const late = (point?.at ?? 0) - (now - minutesAgo * MINUTE_MS);
    expect(late).toBeGreaterThanOrEqual(0);
    expect(late).toBeLessThanOrEqual(1000);
  };
  const first = await pointAt(3 * 24 * 60);
  const second = await pointAt(10);
  const draft = await owner.writeDraft();
  const third = await pointAt(5);

  const between = await around(8.5);
  isAt(between.before, second, 10);
  isAt(between.after, third, 5);
  const early = await around(4 * 24 * 60);
  expect(early.before).toBeUndefined();
  isAt(early.after, first, 3 * 24 * 60);
  const late = await around(0);
  isAt(late.before, third, 5);
  expect(late.after).toBeUndefined();

  const later = await owner.writeDraft();
  const restored = await owner.restore(late.now);
  expect(restored).toMatchObject({ stoppedMails: 0, migrationsRunAgain: [] });
  expect(restored.newestChange).toBe(
    (await owner.api<{ updatedAt: number }>("GET", `/outbox/${draft}`)).updatedAt,
  );
  await expect(owner.mail(later)).rejects.toThrow("not_found");
});

it("gives a point that is older than Cloudflare can look back the oldest time it can", async () => {
  const owner = await person("old-point");
  const day = 24 * 60 * MINUTE_MS;
  const old = await owner.inObject((_, state) => remember(state, Date.now() - 40 * day));

  const found = await findMailPoints(env, owner.tenantId, new Date(Date.now() - day).toISOString());

  if (!found.ok) throw new Error(found.message);
  expect(found.before?.bookmark).toBe(old);
  expect((Date.now() - (found.before?.at ?? 0)) / day).toBeCloseTo(30, 2);
});

it.each([
  ["halfway", MINUTE_MS, HOUR_MS],
  ["at the asked time", MINUTE_MS, 0],
  ["halfway from a time before the first point", 40 * HOUR_MS, HOUR_MS],
])(
  "gives no point rather than a wrong one when a lookup fails %s",
  async (when, askedAgo, youngest) => {
    const owner = await person(`failing-lookup ${when}`);
    await owner.inObject((_, state) => remember(state, Date.now() - 24 * HOUR_MS));
    await owner.inObject((_, { storage }) => {
      const lookup = storage.getBookmarkForTime;
      let failed = false;
      Object.defineProperty(storage, "getBookmarkForTime", {
        value: async (time: number) => {
          const age = Date.now() - time;
          // Only a time that has the point: that answer is wrong when it is lost.
          if (!failed && age < 23 * HOUR_MS && age > youngest) {
            failed = true;
            throw new Error("Cloudflare is away");
          }
          return lookup(time);
        },
      });
    });

    await expect(
      findMailPoints(env, owner.tenantId, new Date(Date.now() - askedAgo).toISOString()),
    ).rejects.toThrow("two answers");
  },
);

it("sets the alarm once the database went back, also when nobody checks it", async () => {
  const owner = await person("alarm");
  const point = await owner.remember();
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
  const { attempt } = await stub.armRestore(owner.tenantId, point);
  expect(await stub.checkRestore(owner.tenantId, attempt, Date.now())).toEqual({ putBack: false });
  await stub.restart().catch(() => {});

  const setAlarm = vi.fn(async () => {});
  await owner.inObject((_, { storage }) => {
    Object.defineProperty(storage, "setAlarm", { value: setAlarm });
  });
  await owner.api("GET", "/outbox");
  await owner.api("GET", "/outbox");

  expect(setAlarm).toHaveBeenCalledOnce();
});

const sweepOf = async ({ tenantId, inObject }: Awaited<ReturnType<typeof person>>) => {
  await inObject(() => {});
  expect(await everyTick(tenantId)).toMatchObject({ sweepFailed: 0 });
};

interface DraftWithFiles {
  readonly outboxMessageId: string;
  readonly attachments: readonly { readonly contentUrl: string }[];
}

const FILE = "the file of the draft";

/** Someone with a draft on their first account, and a second account it can move to. */
const mover = async (tenantId: string) => {
  const owner = await person(tenantId);
  const second = await owner.connect(`${tenantId}-second@remit.test`);
  const id = await owner.writeDraft();
  return {
    ...owner,
    id,
    attach: async () => {
      const path = `/outbox/${id}/attachments`;
      const { outboxAttachmentId, uploadUrl } = await owner.api<{
        outboxAttachmentId: string;
        uploadUrl: string;
      }>("POST", path, { filename: "a.txt", contentType: "text/plain", sizeBytes: FILE.length });
      await env.MAIL.put(new URL(uploadUrl).pathname.replace(UPLOAD_ROUTE_PREFIX, ""), FILE);
      await owner.api("POST", `${path}/${outboxAttachmentId}/complete`);
    },
    move: async () =>
      (await owner.api<DraftWithFiles>("PATCH", `/outbox/${id}`, { accountId: second.accountId }))
        .outboxMessageId,
    files: async (draft: string) => {
      const { attachments } = await owner.api<DraftWithFiles>("GET", `/outbox/${draft}`);
      return Promise.all(
        attachments.map(async ({ contentUrl }) => {
          const key = new URL(contentUrl, "http://localhost").pathname.replace("/content/", "");
          return (await env.MAIL.get(key))?.text();
        }),
      );
    },
    filesOf: (draft: string, accountId = second.accountId) =>
      buildOutboxAttachmentPrefix(deriveAccountConfigId(tenantId), accountId, draft),
    sweep: () => sweepOf(owner),
  };
};

it("puts a draft that moved to another account back with its file, and so does the undo", async () => {
  const owner = await mover("moved");
  await owner.attach();
  const point = await owner.remember();
  const moved = await owner.move();
  await owner.sweep();

  const { undoBookmark } = await owner.restore(point);
  await expect(owner.mail(moved)).rejects.toThrow("not_found");
  await owner.sweep();
  expect(await owner.files(owner.id)).toEqual([FILE]);

  await owner.restore(undoBookmark);
  await expect(owner.mail(owner.id)).rejects.toThrow("not_found");
  await owner.sweep();
  expect(await owner.files(moved)).toEqual([FILE]);
  await owner.send(moved);
  expect(await owner.deliver(owner.jobOf(moved))).toBe("Acked");
  expect(await owner.mail(moved)).toMatchObject({ status: "sent" });
  expect(await mailsSent()).toBe(1);
});

it("keeps the file of a draft that only the undo brings back, for as long as the undo works", async () => {
  const owner = await mover("file-for-undo");
  const point = await owner.remember();
  await owner.attach();
  const moved = await owner.move();
  const { undoBookmark } = await owner.restore(point);
  await owner.api("DELETE", `/outbox/${owner.id}`);
  await owner.sweep();

  await owner.restore(undoBookmark);
  expect(await owner.files(moved)).toEqual([FILE]);

  await owner.restore(point);
  const files = async () => (await env.MAIL.list({ prefix: owner.filesOf(moved) })).objects.length;
  await owner.sweep();
  expect(await files()).toBe(1);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 24 * 60 * 60_000 });
  await owner.sweep().finally(() => vi.useRealTimers());
  expect(await files()).toBe(0);
});

it("keeps the draft files of a person who was put back when the scheduler runs for somebody else", async () => {
  const neighbour = await person("neighbour");
  const owner = await mover("beside-neighbour");
  await owner.attach();
  const point = await owner.remember();
  const moved = await owner.move();

  const { undoBookmark } = await owner.restore(point);
  await sweepOf(neighbour);
  expect(await owner.files(owner.id)).toEqual([FILE]);

  await owner.restore(undoBookmark);
  await sweepOf(neighbour);
  expect(await owner.files(moved)).toEqual([FILE]);
});

it("hides a moved draft when its first account is removed since, and the undo brings it back whole", async () => {
  const owner = await mover("first-removed");
  await owner.attach();
  const point = await owner.remember();
  const moved = await owner.move();
  await owner.api("DELETE", `/accounts/${owner.accountId}`);
  // The first job of the clean-up queues the next, so the list grows while this runs.
  for (const job of owner.jobs) {
    if (!job.event.type.endsWith("AccountDataPurge")) continue;
    expect(await owner.deliver(job)).toBe("Acked");
  }
  expect(
    (await env.MAIL.list({ prefix: owner.filesOf(owner.id, owner.accountId) })).objects,
  ).toEqual([]);

  const { undoBookmark } = await owner.restore(point);
  expect(await owner.api("GET", "/outbox")).toMatchObject({ items: [] });
  await expect(owner.send(owner.id)).rejects.toThrow("not_found");

  await owner.restore(undoBookmark);
  expect(await owner.api("GET", "/outbox")).toMatchObject({ items: [{ outboxMessageId: moved }] });
  expect(await owner.files(moved)).toEqual([FILE]);
});

it("brings back the file of a draft that was sent or deleted between the restore and its undo", async () => {
  const owner = await mover("file-between");
  await owner.attach();
  const { undoBookmark } = await owner.restore(await owner.remember());
  await owner.send(owner.id);
  expect(await owner.deliver(owner.jobOf(owner.id))).toBe("Acked");
  // What the job that files the copy in Sent does with the files of a mail that went out.
  await runInDurableObject(
    env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId)),
    (object: TenantMail) =>
      (
        object as unknown as { composed: { client: RemitClient } }
      ).composed.client.outboxAttachment.discardAll(
        deriveAccountConfigId(owner.tenantId),
        owner.accountId,
        owner.id,
      ),
  );

  await owner.restore(undoBookmark);
  expect(await owner.mail(owner.id)).toMatchObject({ status: "draft" });
  expect(await owner.files(owner.id)).toEqual([FILE]);

  await owner.api("DELETE", `/outbox/${owner.id}`);
  await owner.restore(undoBookmark);
  expect(await owner.files(owner.id)).toEqual([FILE]);
});

it("deletes a file that was added after the restore together with its draft", async () => {
  const owner = await mover("file-after");
  await owner.restore(await owner.remember());
  await owner.attach();
  expect(await owner.files(owner.id)).toEqual([FILE]);

  await owner.api("DELETE", `/outbox/${owner.id}`);

  const prefix = owner.filesOf(owner.id, owner.accountId);
  expect((await env.MAIL.list({ prefix })).objects).toEqual([]);
});

it("refuses a time where it asks for a bookmark, and a time that is not in the last 30 days", async () => {
  const day = 24 * 60 * MINUTE_MS;
  expect(await restoreMail(env, "nobody", new Date().toISOString())).toMatchObject({
    ok: false,
    armed: false,
  });
  for (const time of [
    "yesterday",
    "2026-12-01T10:00:00",
    "2026-13-01T10:00:00Z",
    new Date(Date.now() + day).toISOString(),
    new Date(Date.now() - 31 * day).toISOString(),
  ]) {
    expect(await findMailPoints(env, "nobody", time)).toMatchObject({ ok: false });
  }
});
