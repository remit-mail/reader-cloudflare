import { z } from "zod";
import { commit } from "./commit";
import { apiError } from "./http";
import { log } from "./log";

// The route ids of @remit/web-client's generated TanStack route tree, so a
// concrete path never passes; a route the client gains answers 400 until listed.
const ROUTE_IDS = [
  "/",
  "/calendar",
  "/downloads",
  "/import",
  "/mail",
  "/onboarding",
  "/settings",
  "/downloads/$messageId",
  "/mail/$mailboxId",
  "/mail/brief",
  "/mail/flagged",
  "/mail/outbox",
  "/reset-password/$token",
  "/settings/$slotId",
  "/settings/accounts",
  "/settings/advanced",
  "/settings/appearance",
  "/settings/calendars",
  "/settings/classification",
  "/settings/filters",
  "/settings/folders",
  "/settings/labels",
  "/settings/people",
  "/settings/senders",
  "/settings/spam",
  "/settings/suggested-vips",
  "/settings/warnings",
  "/calendar/",
  "/mail/",
  "/settings/",
  "/calendar/$view/$date",
  "/mail/$mailboxId/$threadId",
  "/mail/brief/$threadId",
  "/mail/flagged/$threadId",
  "/mail/label/$labelId",
  "/mail/$mailboxId/",
  "/mail/brief/",
  "/mail/flagged/",
  "/mail/label/",
  "/mail/outbox/",
  "/calendar/$view/$date/$calendarObjectId",
  "/calendar/$view/$date/new",
  "/mail/$mailboxId/$threadId/$messageId",
  "/mail/$mailboxId/compose/{-$outboxMessageId}",
  "/mail/brief/$threadId/$messageId",
  "/mail/brief/compose/{-$outboxMessageId}",
  "/mail/flagged/$threadId/$messageId",
  "/mail/flagged/compose/{-$outboxMessageId}",
  "/mail/label/$labelId/$threadId",
  "/mail/outbox/compose/{-$outboxMessageId}",
  "/mail/outbox/draft/$outboxMessageId",
  "/calendar/$view/$date/",
  "/mail/$mailboxId/$threadId/",
  "/mail/brief/$threadId/",
  "/mail/flagged/$threadId/",
  "/mail/label/$labelId/",
  "/calendar/$view/$date/$calendarObjectId/$recurrenceId",
  "/calendar/$view/$date/$calendarObjectId/edit",
  "/calendar/$view/$date/suggestion/$suggestionId",
  "/calendar/$view/$date/task/$calendarTaskId",
  "/mail/label/$labelId/$threadId/$messageId",
  "/mail/label/$labelId/compose/{-$outboxMessageId}",
  "/calendar/$view/$date/$calendarObjectId/",
  "/mail/label/$labelId/$threadId/",
  "/calendar/$view/$date/$calendarObjectId/$recurrenceId/edit",
  "/mail/$mailboxId/$threadId/$messageId/$mode/{-$outboxMessageId}",
  "/mail/brief/$threadId/$messageId/$mode/{-$outboxMessageId}",
  "/mail/flagged/$threadId/$messageId/$mode/{-$outboxMessageId}",
  "/calendar/$view/$date/$calendarObjectId/$recurrenceId/",
  "/mail/label/$labelId/$threadId/$messageId/$mode/{-$outboxMessageId}",
] as const;

const clientError = z.object({
  kind: z.enum(["escalated", "signedOut", "offlineContent"]),
  route: z.enum(ROUTE_IDS),
  status: z.int().min(0).max(599).optional(),
  buildCommit: z.string().regex(/^[0-9a-f]{40}$/),
  clientTime: z.iso.datetime(),
});

export const serveClientError = async (request: Request): Promise<Response> => {
  if (request.method !== "POST") {
    return apiError(405, "MethodNotAllowed", "Report a client error with POST", {
      Allow: "POST",
    });
  }
  const parsed = clientError.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) {
    return apiError(400, "ValidationError", "The client error is outside the allowlist");
  }
  const { kind, route, status, buildCommit, clientTime } = parsed.data;
  log.warn("client error", {
    event: "client.error",
    clientKind: kind,
    clientRoute: route,
    clientStatus: status,
    buildCommit,
    clientTime,
    workerCommit: commit,
  });
  return new Response(null, { status: 204 });
};
