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

export const bindingFor = (env: MailEnv, family: QueueFamily): Queue<QueueEnvelope> => {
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

/** The same bindings, which tell `queued` about every mail job that went on its queue. */
export const watchMailQueues = <E extends MailEnv>(
  env: E,
  queued: (envelope: QueueEnvelope) => void,
): E => {
  const watched = (queue: Queue<QueueEnvelope>): Queue<QueueEnvelope> => ({
    metrics: () => queue.metrics(),
    send: async (envelope, options) => {
      const sent = await queue.send(envelope, options);
      queued(envelope);
      return sent;
    },
    sendBatch: async (messages, options) => {
      const batch = [...messages];
      const sent = await queue.sendBatch(batch, options);
      for (const { body } of batch) queued(body);
      return sent;
    },
  });
  return {
    ...env,
    SYNC: watched(env.SYNC),
    BODY_QUEUE: watched(env.BODY_QUEUE),
    MUTATION_QUEUE: watched(env.MUTATION_QUEUE),
  };
};

const byFamily = (events: readonly QueuedEvent[]): ReadonlyMap<QueueFamily, QueuedEvent[]> => {
  const groups = new Map<QueueFamily, QueuedEvent[]>();
  for (const event of events) {
    const family = FAMILY_OF[event.type];
    groups.set(family, [...(groups.get(family) ?? []), event]);
  }
  return groups;
};

export const queueProducer = <K extends QueueKind, E extends ReaderEvent>(
  kind: K,
  env: MailEnv,
  tenantId: string,
  restoreOf: () => string | undefined = () => undefined,
): QueueProducerOf<K, QueueMessage<E>> => {
  const stamped = <Event extends ReaderEvent>(event: Event): QueueEnvelope<Event> =>
    envelopeOf({ tenantId, correlationId: currentCorrelationId(), restore: restoreOf() }, event);
  const send = async ({ body }: QueueMessage<ReaderEvent>): Promise<void> => {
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
    await bindingFor(env, FAMILY_OF[body.type]).send(stamped(body)).catch(refuseQuota);
  };
  return {
    kind,
    send,
    sendBatch: async (messages) => {
      const events: ReaderEvent[] = messages.map(({ body }) => body);
      for (const [family, group] of byFamily(events.filter(isQueued))) {
        await bindingFor(env, family)
          .sendBatch(group.map((event) => ({ body: stamped(event) })))
          .catch(refuseQuota);
      }
      for (const event of events) if (!isQueued(event)) await send({ body: event });
      return { refused: new Set<number>() };
    },
  };
};
