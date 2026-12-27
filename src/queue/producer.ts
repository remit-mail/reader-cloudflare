import type { QueueKind, QueueMessage, QueueProducerOf } from "@remit/data-ports";
import type { MailEnv } from "../env";
import { errorKindOf, messageOf, refuseQuota } from "../error-kind";
import { currentCorrelationId, log } from "../log";
import {
  envelopeOf,
  FAMILY_OF,
  isQueued,
  type QueuedEvent,
  type QueueEnvelope,
  type QueueFamily,
  type ReaderEvent,
} from "./routing";

const bindingFor = (env: MailEnv, family: QueueFamily): Queue<QueueEnvelope> => {
  switch (family) {
    case "sync":
      return env.SYNC;
    case "body":
      return env.BODY_QUEUE;
    case "mutation":
      return env.MUTATION_QUEUE;
    case "smtp":
      return env.SMTP_QUEUE;
    case "fanout":
      return env.FANOUT_QUEUE;
    case "calendar":
      return env.CALENDAR_QUEUE;
  }
};

const byFamily = (events: readonly QueuedEvent[]): ReadonlyMap<QueueFamily, QueuedEvent[]> => {
  const groups = new Map<QueueFamily, QueuedEvent[]>();
  for (const event of events) {
    const family = FAMILY_OF[event.type];
    groups.set(family, [...(groups.get(family) ?? []), event]);
  }
  return groups;
};

// Old mail waits until its age limit can be set (remit-mail/reader#2199). The store still says which
// texts are missing, so without this the first account sync after a restart goes on with them.
const leavesOut = (event: ReaderEvent): boolean => {
  if (!("isOldMail" in event)) return false;
  log.info("old mail waits for its age limit", { event: "body.old-mail" });
  return true;
};

interface ProducerOptions {
  readonly restoreOf?: () => string | undefined;
  /** How long the queue holds back each job. */
  readonly delaySeconds?: number;
}

export const queueProducer = <K extends QueueKind, E extends ReaderEvent>(
  kind: K,
  env: MailEnv,
  tenantId: string,
  { restoreOf = () => undefined, delaySeconds = 0 }: ProducerOptions = {},
): QueueProducerOf<K, QueueMessage<E>> => {
  const stamped = <Event extends ReaderEvent>(event: Event): QueueEnvelope<Event> =>
    envelopeOf({ tenantId, correlationId: currentCorrelationId(), restore: restoreOf() }, event);
  const send = async ({ body }: QueueMessage<ReaderEvent>): Promise<void> => {
    if (leavesOut(body)) return;
    if (!isQueued(body)) {
      await env.CALENDAR_JOBS.create({ id: body.eventId, params: stamped(body) }).catch(
        (error: unknown) => {
          log.error("a calendar job did not start", {
            type: body.type,
            errorKind: errorKindOf(error),
            error: messageOf(error),
          });
          // Has to be a 500: Google sends a report again after that, and not after a 429.
          // Cloudflare's own words could make a 429 of it, so only the log has them.
          throw new Error("a calendar job did not start", { cause: error });
        },
      );
      return;
    }
    await bindingFor(env, FAMILY_OF[body.type])
      .send(stamped(body), { delaySeconds })
      .catch(refuseQuota);
  };
  return {
    kind,
    send,
    sendBatch: async (messages) => {
      const events: ReaderEvent[] = messages.map(({ body }) => body).filter((e) => !leavesOut(e));
      for (const [family, group] of byFamily(events.filter(isQueued))) {
        await bindingFor(env, family)
          .sendBatch(
            group.map((event) => ({ body: stamped(event) })),
            { delaySeconds },
          )
          .catch(refuseQuota);
      }
      for (const event of events) if (!isQueued(event)) await send({ body: event });
      return { refused: new Set<number>() };
    },
  };
};
