import { d1Queries, withD1Meter } from "../db/client";
import { errorKindOf, messageOf } from "../error-kind";
import { type ConsumeReport, type MailCost, withLogContext } from "../log";
import type { LoggedFamily, QueueEnvelope, QueueFamily, ReaderEvent } from "../queue/routing";
import { metered } from "./pool";

export class UnservedEventError extends Error {
  readonly family: QueueFamily;
  readonly type: ReaderEvent["type"];

  constructor(family: QueueFamily, type: ReaderEvent["type"]) {
    super(`the ${family} queue has no consumer for ${type} in this Worker yet`);
    this.name = "UnservedEventError";
    this.family = family;
    this.type = type;
  }
}

const accountOf = (event: ReaderEvent): Record<string, string> =>
  "accountId" in event && typeof event.accountId === "string" ? { accountId: event.accountId } : {};

// `mail` is read once the job has settled, so the job can count its calls into it.
export const reportedJob = (
  family: LoggedFamily,
  { tenantId, correlationId, event }: QueueEnvelope<ReaderEvent>,
  attempt: number,
  mail: Readonly<MailCost>,
  run: () => Promise<void>,
): Promise<ConsumeReport> => {
  const pool = { waitedMs: 0 };
  const cost = () => ({
    poolWaitMs: pool.waitedMs,
    d1Queries: d1Queries(),
    mailCalls: mail.mailCalls,
    slowestMailCallMs: mail.slowestMailCallMs,
    medianMailCallMs: mail.medianMailCallMs,
  });
  const fields = { correlationId, tenantId, family, attempt, ...accountOf(event) };
  return withLogContext(fields, () =>
    withD1Meter(() =>
      metered(pool, run).then(
        (): ConsumeReport => ({ outcome: "Acked", ...cost() }),
        (error: unknown): ConsumeReport => ({
          outcome: "Retried",
          ...cost(),
          errorKind: errorKindOf(error),
          error: messageOf(error),
        }),
      ),
    ),
  );
};
