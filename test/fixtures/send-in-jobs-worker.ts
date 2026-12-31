import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { readSentMessage } from "@remit/imap-worker/process";
import { expect, inject, type ProvidedContext } from "vitest";
import type { Env, JobsEnv } from "../../src/env";
import type { MailAnswer, MailCaller, MailUnit } from "../../src/mail/mail-sql";
import { restoreMail } from "../../src/mail-restore";
import { attemptsOn, type QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "./person";
import { remember } from "./point-in-time";

const env = testEnv as unknown as Env;

/**
 * The calls of a send to the mail database: the empty one, the mail, its files, its event, the claim,
 * the look at the claim before the last line, the result, and the counter of the address.
 */
export const CALLS = 8;

/** What stands between a send and its call `n` to the mail database. */
export type Break = (n: number, call: () => Promise<MailAnswer>) => Promise<MailAnswer>;

/** Someone who wrote a mail and pressed Send, while the jobs Worker has the queue of the sends. */
export const senderOn = async (
  server: keyof ProvidedContext["mailServers"],
  tenantId: string,
  bindings: Partial<JobsEnv> = {},
) => {
  const { smtpPort, control } = inject("mailServers")[server];
  const mailServer = async (
    method: "GET" | "POST",
    path = "/",
  ): Promise<{ connections: number; mails: number }> =>
    (await fetch(`${control}${path}`, { method })).json();
  await mailServer("POST", "/reset");
  await mailServer("POST", "/answer");

  const person = await personWith(tenantId);
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    // A restore starts the object again, without the queues of the test.
    await person.inObject(() => {});
    const response = await person.api(method, path, body);
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text || "null");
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
  const { outboxMessageId } = await api<{ outboxMessageId: string }>("POST", "/outbox", {
    accountId,
    toAddresses: ["recipient@remit.test"],
    subject: "Once",
    textBody: "This mail arrives once.",
  });
  const path = `/outbox/${outboxMessageId}`;
  const point = () => person.inObject((_, state) => remember(state));

  const lastSend = (): QueueEnvelope => {
    const job = person.jobs.findLast(({ event }) => event.type === "SEND_MESSAGE");
    if (job === undefined) throw new Error("the send was not queued");
    return job;
  };
  const deliver = (attempt = 1, job = lastSend(), replaced: Partial<JobsEnv> = {}) =>
    person.deliver(job, attempt, "smtp", {
      takenBy: "JobsWorker",
      bindings: { ...bindings, ...replaced },
    });

  return {
    path,
    api,
    point,
    mailServer,
    lastSend,
    deliver,
    /** Gives the job to the place where production sends, the mail object. */
    deliverToObject: (job: QueueEnvelope) => person.deliver(job),
    deadLetter: (job: QueueEnvelope, takenBy: "JobsWorker" | "AppWorker" = "JobsWorker") =>
      person.deliver(job, 1, "dlq", { takenBy }),
    /** The first delivery, with something in the way of its calls. */
    deliverThrough: (breaks: Break) => {
      const { TENANT_MAIL } = env;
      let n = 0;
      return deliver(1, lastSend(), {
        TENANT_MAIL: {
          idFromName: (name: string) => TENANT_MAIL.idFromName(name),
          get: (id: DurableObjectId) => ({
            mailSql: (units: MailUnit[], caller: MailCaller) => {
              n += 1;
              return breaks(n, async () => TENANT_MAIL.get(id).mailSql(units, caller));
            },
          }),
        } as unknown as JobsEnv["TENANT_MAIL"],
      });
    },
    restore: async (to: string) => {
      const done = await restoreMail(env, tenantId, to);
      if (!done.ok) throw new Error(done.message);
      await person.inObject(() => {});
    },
    /** How many mails arrived, and what the person sees once each filing job wrote what it knows. */
    outcome: async (): Promise<string> => {
      const accountConfigId = deriveAccountConfigId(tenantId);
      const { status, mayHaveArrivedAt } = await person.inObject(async ({ mail }) => {
        for (const { event } of person.jobs) {
          if (event.type === "APPEND_SENT_MESSAGE")
            await readSentMessage(mail.outboxMessage, accountConfigId, event);
        }
        return mail.outboxMessage.get(accountConfigId, outboxMessageId);
      });
      const { mails } = await mailServer("GET");
      const isMarked = status === "draft" && mayHaveArrivedAt !== undefined;
      return `${mails} ${status}${isMarked ? ", may have arrived" : ""}`;
    },
  };
};

export type Sender = Awaited<ReturnType<typeof senderOn>>;

export const NOT_SENT = "0 failed";
export const MAY_BE_SENT = "0 unfiled";
export const SENT = "1 sent";

/** The same outcome for each of these calls. */
export const each = (calls: number, outcome: string): string[] => Array(calls).fill(outcome);

export interface Broken {
  readonly mail: Sender;
  /** The job of the send. */
  readonly job: QueueEnvelope;
  /** The call that something happens at. */
  readonly at: number;
  /** The points where the mail was a draft, and where it was queued. */
  readonly draft: string;
  readonly queued: string;
  /** What goes on beside the send. */
  readonly beside: Promise<unknown>[];
  /** Ends the first delivery there and then, as when Cloudflare stops the Worker. */
  readonly die: () => Promise<never>;
}

/** Breaks each call of a send once, lets the queue do what it does next, and gives what is left. */
export const outcomesOf = async (
  server: keyof ProvidedContext["mailServers"],
  name: string,
  breaksOf: (broken: Broken) => Break,
): Promise<string[]> => {
  const outcomes: string[] = [];
  for (let at = 1; at <= CALLS; at += 1) {
    const mail = await senderOn(server, `${name.replaceAll(" ", "-")}-${at}`);
    const draft = await mail.point();
    await mail.api("POST", `${mail.path}/send`);
    const queued = await mail.point();
    const job = mail.lastSend();
    const beside: Promise<unknown>[] = [];
    const died = Promise.withResolvers<"Retried">();
    const die = () => {
      died.resolve("Retried");
      return new Promise<never>(() => {});
    };
    const breaks = breaksOf({ mail, job, at, draft, queued, beside, die });
    let reached = 0;
    const first = mail.deliverThrough((n, call) => {
      reached = n;
      return breaks(n, call);
    });

    let answer = await Promise.race([first, died.promise]);
    expect(reached).toBeGreaterThanOrEqual(at);
    await Promise.all(beside);
    for (let attempt = 2; answer === "Retried" && attempt <= attemptsOn("smtp"); attempt += 1)
      answer = await mail.deliver(attempt, job);
    if (answer === "Retried") await mail.deadLetter(job);
    // A job that did nothing yet goes back on the queue as a new one.
    if (mail.lastSend() !== job) await mail.deliver();
    outcomes.push(await mail.outcome());
  }
  return outcomes;
};
