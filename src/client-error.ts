import { z } from "zod";
import type { Tenant } from "./access";
import { commit } from "./commit";
import { apiError } from "./http";
import { log } from "./log";

const clientError = z.object({
  kind: z.enum(["escalated", "signedOut", "offlineContent"]),
  route: z.string().regex(/^\/$|^(?:\/(?:[a-z][a-z-]*|:[a-z][A-Za-z]*))+$/),
  status: z.int().min(0).max(599).optional(),
  buildCommit: z.string().regex(/^[0-9a-f]{40}$/),
  clientTime: z.iso.datetime(),
});

export const serveClientError = async (request: Request, tenant: Tenant): Promise<Response> => {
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
    accountConfigId: tenant.accountConfigId,
    clientKind: kind,
    clientRoute: route,
    clientStatus: status,
    buildCommit,
    clientTime,
    workerCommit: commit,
  });
  return new Response(null, { status: 204 });
};
