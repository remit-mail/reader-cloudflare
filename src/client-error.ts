import { ROUTE_IDS } from "@remit/web-client/route-ids";
import { z } from "zod";
import { commit } from "./commit";
import { apiError, refusedApiBody } from "./http";
import { log } from "./log";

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
  const refused = refusedApiBody(request);
  if (refused !== undefined) return refused;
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
