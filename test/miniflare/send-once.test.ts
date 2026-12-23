import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { UserIdentity } from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { expect, inject, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { attemptsOn, type QueueEnvelope } from "../../src/queue/routing";

const env = testEnv as unknown as Env;
const { smtpPort, control } = inject("mailServers").sendOnce;

const LAST = attemptsOn("smtp");
const MAY_HAVE_ARRIVED = expect.stringContaining("may already have been delivered");
const UNFILED = { status: "unfiled", lastError: MAY_HAVE_ARRIVED };

const mailServer = async (
  method: "GET" | "POST",
  path = "/",
): Promise<{ connections: number; mails: number }> =>
  (await fetch(`${control}${path}`, { method })).json();

const tookTheMail = () =>
  vi.waitFor(async () => expect(await mailServer("GET")).toMatchObject({ mails: 1 }));

/** Someone who just pressed Send, and the job that did it. */
const sender = async (tenantId: string) => {
  const jobs: QueueEnvelope[] = [];
  const queue = { send: async (job: QueueEnvelope) => void jobs.push(job) };
  const queued = (type: string) => jobs.filter((job) => job.event.type === type);

  const inObject = <T>(
    work: (mail: TenantRepositories, state: DurableObjectState) => T | Promise<T>,
  ): Promise<T> =>
    // A stopped object breaks its stub, so each call takes a new one.
    runInDurableObject(
      env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)),
      (object: TenantMail, state) => {
        const inside = object as unknown as { env: object; mail: TenantRepositories };
        Object.assign(inside.env, { SYNC: queue, SMTP_QUEUE: queue, MUTATION_QUEUE: queue });
        return work(inside.mail, state);
      },
    );

  const identity: UserIdentity = {
    kind: "user",
    accountConfigId: deriveAccountConfigId(tenantId),
    sub: tenantId,
    email: `${tenantId}@remit.test`,
  };
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId)).api(
      new Request(`http://localhost/api${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      identity,
      false,
      tenantId,
      "send-once",
      "Host",
    );
    if (!response.ok) throw new Error(`${method} ${path}: ${await response.text()}`);
    return response.json();
  };

  const bindQueues = () => inObject(() => {});

  await mailServer("POST", "/reset");
  await bindQueues();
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
  const { accountId } = await connect(identity.email);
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

  const deliver = async (name: "test-smtp" | "test-dlq", attempts: number, job: QueueEnvelope) => {
    const batch = createMessageBatch(name, [
      { id: `${tenantId}-${name}-${attempts}`, timestamp: new Date(), attempts, body: job },
    ]);
    // A stopped object comes back without them.
    await bindQueues();
    await worker.queue(batch, env);
    const { explicitAcks } = await getQueueResult(batch, createExecutionContext());
    return explicitAcks.length === 1 ? "Acked" : "Retried";
  };

  return {
    accountId,
    api,
    connect,
    inObject,
    lastSend,
    delivery: (attempts: number, job = ownJob) => deliver("test-smtp", attempts, job),
    deadLetter: (job = ownJob) => deliver("test-dlq", 1, job),
    stop: () => inObject((_, state) => state.abort()).catch(() => {}),
    outbox: () => api<{ status: string; lastError?: string }>("GET", `/outbox/${outboxMessageId}`),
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

it("lets the dead letter settle a send that stopped in its last delivery", async () => {
  const mail = await sender("stopped-last");
  const cutOff = mail.delivery(LAST);
  await tookTheMail();
  await mail.stop();
  expect(await cutOff).toBe("Retried");

  await mailServer("POST", "/answer");
  expect(await mail.deadLetter()).toBe("Acked");

  expect(await mail.outbox()).toMatchObject(UNFILED);
  expect(await mailServer("GET")).toEqual({ connections: 1, mails: 1 });
});

it("lets the dead letter fail a mail that ran out of deliveries before its send", async () => {
  const mail = await sender("never-sent");
  await mailServer("POST", "/answer");

  expect(await mail.deadLetter()).toBe("Acked");

  expect(await mail.outbox()).toMatchObject({
    status: "failed",
    lastError: expect.stringContaining("it was not sent"),
  });
  expect(await mailServer("GET")).toEqual({ connections: 0, mails: 0 });
});

it.each([
  ["delivery", (mail: Mail) => mail.delivery(LAST)],
  ["dead letter", (mail: Mail) => mail.deadLetter()],
] as const)("keeps a second %s waiting while the first still sends", async (name, second) => {
  const mail = await sender(`overlap-${name}`);
  const first = mail.delivery(LAST - 1);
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
});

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
      expect(await mail.outbox()).toMatchObject({ status: "sent" });
      expect(await mailServer("GET")).toEqual({ connections: 1, mails: 1 });
      return;
    }
    expect(status).toBe("sending");
    expect(await mail.outbox()).toMatchObject(UNFILED);
    const { connections, mails } = await mailServer("GET");
    expect(connections).toBeLessThanOrEqual(1);
    expect(mails).toBeLessThanOrEqual(1);
  },
);
