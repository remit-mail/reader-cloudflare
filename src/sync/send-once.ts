import { handleSendMessage, type SendMessageContext } from "@remit/smtp-worker/process";
import type { SendMail } from "../mail/mail-jobs";

type OutboxPort = SendMessageContext["ports"]["outboxMessage"];

type Outcome =
  | { readonly state: "Sent"; readonly write: Parameters<OutboxPort["markSent"]> }
  | { readonly state: "Unfiled"; readonly write: Parameters<OutboxPort["update"]> };

// Reader writes one of these two once the mail server has the mail, or may have it.
const noting = (outbox: OutboxPort, note: (outcome: Outcome) => void): OutboxPort =>
  Object.assign(Object.create(outbox) as OutboxPort, {
    markSent: (...write: Parameters<OutboxPort["markSent"]>) => {
      note({ state: "Sent", write });
      return outbox.markSent(...write);
    },
    update: (...write: Parameters<OutboxPort["update"]>) => {
      if (write[2].status === "unfiled") note({ state: "Unfiled", write });
      return outbox.update(...write);
    },
  });

const writeOutcome = (outbox: OutboxPort, outcome: Outcome): Promise<unknown> =>
  outcome.state === "Sent" ? outbox.markSent(...outcome.write) : outbox.update(...outcome.write);

const isNotFound = (error: unknown): boolean =>
  error instanceof Error && error.name === "NotFoundError";

// Reader sends a row it finds at `sending` again, and only a call to the tenant object ends
// that status. So this object first notes the outcome in its own storage, and keeps the note
// until the job is done. A try that finds a note never sends: it writes the outcome, and
// queues the copy for Sent again, which files one copy however often it is queued.
export const sendOnce =
  ({ kv }: Pick<DurableObjectStorage, "kv">, context: SendMessageContext): SendMail =>
  async (event, attempt) => {
    const { ports, messageManagement } = context;
    const { accountId, outboxMessageId, eventId } = event;
    const key = `sendOutcome:${outboxMessageId}`;
    const outcome = kv.get<Outcome>(key);
    if (outcome === undefined) {
      const outboxMessage = noting(ports.outboxMessage, (noted) => kv.put(key, noted));
      await handleSendMessage(event, { ...context, ports: { ...ports, outboxMessage } }, attempt);
    } else {
      const row = await writeOutcome(ports.outboxMessage, outcome).catch((error: unknown) => {
        // The copy is filed, or the account is gone.
        if (isNotFound(error)) return null;
        throw error;
      });
      if (row !== null && outcome.state === "Sent") {
        await messageManagement.send({
          body: {
            type: "APPEND_SENT_MESSAGE",
            accountId,
            outboxMessageId,
            eventId,
            timestamp: Date.now(),
          },
        });
      }
    }
    kv.delete(key);
  };
