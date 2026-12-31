import { APPENDED_UID_BY_SERVER } from "@remit/data-ports";
import { verifySmtpConnection } from "@remit/smtp-service";
import { expect, inject, it, vi } from "vitest";
import migrations from "../../migrations/mail/migrations";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import { workersSmtpSocket } from "../../src/mail/smtp-connect";
import type { QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";

const { smtpPort, control } = inject("mailServers").sendOnce;

const MAY_HAVE_ARRIVED = expect.stringContaining("may already have been delivered");
const UNFILED = { status: "unfiled", lastError: MAY_HAVE_ARRIVED };

const mailServer = async (
  method: "GET" | "POST",
  path = "/",
): Promise<{ connections: number; mails: number }> =>
  (await fetch(`${control}${path}`, { method })).json();

const tookTheMail = () =>
  vi.waitFor(async () => expect(await mailServer("GET")).toMatchObject({ mails: 1 }));

interface Outbox {
  outboxMessageId: string;
  subject?: string;
  status: string;
  lastError?: string;
}

/** Production's place for the dead letters, and its way back. */
const PLACES = ["JobsWorker", "AppWorker"] as const;

/** Someone who just pressed Send, and the job that did it. */
const sender = async (tenantId: string, deadLettersIn: (typeof PLACES)[number] = "JobsWorker") => {
  const person = await personWith(tenantId, deadLettersIn);
  const queued = (type: string) => person.jobs.filter((job) => job.event.type === type);
  const inObject = <T>(
    work: (mail: TenantRepositories, state: DurableObjectState) => T | Promise<T>,
  ): Promise<T> => person.inObject(({ mail }, state) => work(mail, state));
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await person.api(method, path, body);
    if (!response.ok) throw new Error(`${method} ${path}: ${await response.text()}`);
    return response.json();
  };

  await mailServer("POST", "/reset");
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
  const { outboxMessageId } = await api<{ outboxMessageId: string }>("POST", "/outbox", {
    accountId,
    toAddresses: ["recipient@remit.test"],
    subject: "Once",
    textBody: "This mail arrives once.",
    sendImmediately: true,
  });
  const lastSend = () => {
    const job = queued("SEND_MESSAGE").at(-1);
    if (job === undefined) throw new Error("the send was not queued");
    return job;
  };
  const ownJob = lastSend();

  return {
    accountId,
    api,
    connect,
    inObject,
    stopAtSend: person.stopAtSend,
    lastSend,
    delivery: (attempts: number, job = ownJob) => person.deliver(job, attempts),
    deadLetter: (job = ownJob) => person.deliver(job, 1, "dlq"),
    stop: () => inObject((_, state) => state.abort()).catch(() => {}),
    outbox: () => api<{ status: string; lastError?: string }>("GET", `/outbox/${outboxMessageId}`),
    filing: () => {
      const job = queued("APPEND_SENT_MESSAGE").at(-1);
      if (job === undefined) throw new Error("the copy for Sent was not queued");
      return job;
    },
    copiesForSent: () => queued("APPEND_SENT_MESSAGE").length,
  };
};

type Mail = Awaited<ReturnType<typeof sender>>;

it("sends one mail when the object stops in the middle of a send, and says that it may have arrived", async () => {
  const mail = await sender("stopped");
  const cutOff = mail.delivery(1);
  await tookTheMail();
  await mail.stop();
  expect(await cutOff).toBe("Retried");
  expect(await mail.outbox()).toMatchObject({ status: "sending" });

  await mailServer("POST", "/answer");
  expect(await mail.delivery(2)).toBe("Acked");

  expect(await mail.outbox()).toMatchObject(UNFILED);
  expect(await mailServer("GET")).toEqual({ connections: 1, mails: 1 });
});

it.each(PLACES)(
  "lets the dead letter settle a send that stopped in its last delivery: %s",
  async (place) => {
    const mail = await sender(`stopped-last-${place}`, place);
    const cutOff = mail.delivery(1);
    await tookTheMail();
    await mail.stop();
    expect(await cutOff).toBe("Retried");

    await mailServer("POST", "/answer");
    expect(await mail.deadLetter()).toBe("Acked");

    expect(await mail.outbox()).toMatchObject(UNFILED);
    expect(await mailServer("GET")).toEqual({ connections: 1, mails: 1 });
  },
);

it.each(PLACES)(
  "lets the dead letter fail a mail that ran out of deliveries before its send: %s",
  async (place) => {
    const mail = await sender(`never-sent-${place}`, place);
    await mailServer("POST", "/answer");

    expect(await mail.deadLetter()).toBe("Acked");

    expect(await mail.outbox()).toMatchObject({
      status: "failed",
      lastError: expect.stringContaining("it was not sent"),
    });
    expect(await mailServer("GET")).toEqual({ connections: 0, mails: 0 });
  },
);

it.each(PLACES)(
  "leaves a mail at sent when the queue gives up on a copy that the mail server files itself: %s",
  async (place) => {
    const mail = await sender(`server-files-copy-${place}`, place);
    await mailServer("POST", "/answer");
    expect(await mail.delivery(1)).toBe("Acked");
    await mail.inObject((_, { storage }) =>
      storage.sql.exec("UPDATE outbox_message SET appended_uid = ?", APPENDED_UID_BY_SERVER),
    );

    expect(await mail.deadLetter(mail.filing())).toBe("Acked");

    expect(await mail.outbox()).toMatchObject({ status: "sent" });
  },
);

it.each(PLACES.flatMap((place) => ["sent", "sending"].map((status) => [status, place] as const)))(
  "says that a mail is sent but not filed when the queue gives up on its copy, at %s: %s",
  async (status, place) => {
    const mail = await sender(`never-filed-${status}-${place}`, place);
    await mailServer("POST", "/answer");
    expect(await mail.delivery(1)).toBe("Acked");
    if (status === "sending") {
      await mail.inObject((_, { storage }) =>
        storage.sql.exec(
          "UPDATE outbox_message SET status = ?, sent_at = NULL, updated_at = claimed_at",
          status,
        ),
      );
    }

    expect(await mail.deadLetter(mail.filing())).toBe("Acked");

    expect(await mail.outbox()).toMatchObject({
      status: "unfiled",
      sentAt: expect.any(Number),
      lastError: expect.stringContaining("couldn't store a copy in Sent"),
    });
  },
);

it.each([
  ["delivery", "JobsWorker", (mail: Mail) => mail.delivery(2)],
  ["dead letter", "JobsWorker", (mail: Mail) => mail.deadLetter()],
  ["dead letter", "AppWorker", (mail: Mail) => mail.deadLetter()],
] as const)(
  "keeps a second %s waiting while the first still sends: %s",
  async (name, place, second) => {
    const mail = await sender(`overlap-${name}-${place}`, place);
    const first = mail.delivery(1);
    await tookTheMail();
    const ended = vi.fn();
    const later = second(mail).finally(ended);
    // Time enough for the second to settle the mail, if nothing held it back.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ended).not.toHaveBeenCalled();
    expect(await mail.outbox()).toMatchObject({ status: "sending" });

    await mailServer("POST", "/answer");
    expect(await Promise.all([first, later])).toEqual(["Acked", "Acked"]);

    expect(await mail.outbox()).toMatchObject({ status: "sent" });
    expect(mail.copiesForSent()).toBe(1);
    expect(await mailServer("GET")).toEqual({ connections: 1, mails: 1 });
  },
);

it("sends nothing for a late job of a draft that moved to another account", async () => {
  const mail = await sender("moved");
  await mailServer("POST", "/answer");
  const second = await mail.connect("second@remit.test");
  const draft = await mail.api<{ outboxMessageId: string }>("POST", "/outbox", {
    accountId: mail.accountId,
    toAddresses: ["recipient@remit.test"],
    subject: "Moved",
    textBody: "This mail leaves from the second account.",
  });
  const moved = await mail.api<{ outboxMessageId: string }>(
    "PATCH",
    `/outbox/${draft.outboxMessageId}`,
    { accountId: second.accountId },
  );
  expect(moved.outboxMessageId).not.toBe(draft.outboxMessageId);
  const job = mail.lastSend();
  const late = {
    ...job,
    event: { ...job.event, outboxMessageId: draft.outboxMessageId },
  } as QueueEnvelope;

  expect(await mail.delivery(1, late)).toBe("Acked");
  expect(await mail.deadLetter(late)).toBe("Acked");
  expect(await mailServer("GET")).toEqual({ connections: 0, mails: 0 });

  await mail.api("POST", `/outbox/${moved.outboxMessageId}/send`);
  expect(await mail.delivery(1, mail.lastSend())).toBe("Acked");
  expect(await mailServer("GET")).toEqual({ connections: 1, mails: 1 });
});

it.each([
  ["a draft", "before", "draft"],
  ["a draft", "after", "draft"],
  ["a new mail", "before", "failed"],
  ["a new mail", "after", "failed"],
] as const)(
  "sends %s once when remit stops just %s its job is on the queue",
  async (kind, moment, status) => {
    const mail = await sender(`stop-${moment}-${status}`);
    await mailServer("POST", "/answer");
    const own = mail.lastSend();
    const written = {
      accountId: mail.accountId,
      toAddresses: ["recipient@remit.test"],
      subject: "Cut off",
      textBody: "remit stops right after Send.",
    };
    const draft = kind === "a draft" && (await mail.api<Outbox>("POST", "/outbox", written));
    await mail.stopAtSend(moment);
    await expect(
      draft
        ? mail.api("POST", `/outbox/${draft.outboxMessageId}/send`)
        : mail.api("POST", "/outbox", { ...written, sendImmediately: true }),
    ).rejects.toThrow();
    await mail.inObject(() => {});
    const { items } = await mail.api<{ items: Outbox[] }>("GET", "/outbox");
    const cutOff = items.find(({ subject }) => subject === written.subject);
    expect(cutOff).toMatchObject({ status });

    if (moment === "before") expect(mail.lastSend()).toBe(own);
    const first = moment === "after" ? [mail.lastSend()] : [];
    await mail.api("POST", `/outbox/${cutOff?.outboxMessageId}/send`);
    for (const job of [...first, mail.lastSend()])
      expect(await mail.delivery(1, job)).toBe("Acked");

    expect(await mailServer("GET")).toEqual({ connections: 1, mails: 1 });
  },
);

it("turns a mail that was stuck on Queued into one that may have been sent", async () => {
  const mail = await sender("stuck");
  await mailServer("POST", "/answer");
  await mail.inObject((_, { storage }) => {
    storage.sql.exec("UPDATE outbox_message SET updated_at = updated_at - 2 * 3600 * 1000");
    storage.sql.exec(migrations.migrations["20261223215211_outbox_queued_without_job"] ?? "");
  });

  expect(await mail.outbox()).toMatchObject(UNFILED);
  expect(await mail.delivery(1)).toBe("Acked");
  expect(await mailServer("GET")).toEqual({ connections: 0, mails: 0 });
});

// The object stops this many milliseconds after it claimed the mail, and "at once"
// is before the claim is stored. The send is over the wire within the later ones.
const MOMENTS = ["at once", 0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 18, 21, 25] as const;

it.each(MOMENTS)(
  "never sends two mails when the object stops after the claim: %s",
  async (moment) => {
    const mail = await sender(`claimed-${moment}`);
    await mail.inObject(({ outboxMessage }, state) => {
      const write = outboxMessage.updateIfUnchanged.bind(outboxMessage);
      outboxMessage.updateIfUnchanged = async (...args) => {
        const claimed = await write(...args);
        if (moment === "at once") state.abort();
        else setTimeout(() => state.abort(), moment);
        return claimed;
      };
    });

    expect(await mail.delivery(1)).toBe("Retried");
    const { status } = await mail.outbox();
    await mailServer("POST", "/answer");
    expect(await mail.delivery(2)).toBe("Acked");

    if (moment === "at once") {
      expect(status).toBe("queued");
      expect(await mail.outbox()).toMatchObject({ status: "failed" });
      expect(await mailServer("GET")).toEqual({ connections: 0, mails: 0 });
      return;
    }
    expect(status).toBe("sending");
    expect(await mail.outbox()).toMatchObject(UNFILED);
    const { connections, mails } = await mailServer("GET");
    expect(connections).toBeLessThanOrEqual(1);
    expect(mails).toBeLessThanOrEqual(1);
  },
);

it("signs in without encryption at a host that allows it, but never for an account set to STARTTLS", async () => {
  const signIn = (startTls: boolean) =>
    verifySmtpConnection({
      host: "127.0.0.1",
      port: smtpPort,
      secure: false,
      startTls,
      user: "person@remit.test",
      credentials: { kind: "password", password: "password" },
      getSocket: workersSmtpSocket,
    });

  expect(await signIn(false)).toEqual({ success: true });
  expect(await signIn(true)).toEqual({
    success: false,
    error: expect.stringContaining("doesn't offer STARTTLS"),
  });
});
