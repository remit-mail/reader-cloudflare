import { requireServiceTenant } from "./access";
import { TIME_LOOKUP_PATH } from "./api/paths";
import type { Env } from "./env";
import { apiError, notFound, unauthorized } from "./http";
import { log } from "./log";
import {
  type TimeLookupAnswer,
  type TimeLookupStep,
  timeLookupStep,
} from "./mail/time-lookup-step";
import { countRemovedMailboxes } from "./removed-mailboxes/count";
import { tenantMail } from "./stubs";

const measure = async (
  env: Env,
  tenantId: string,
  step: TimeLookupStep,
): Promise<TimeLookupAnswer> => {
  const answer = await tenantMail(env, tenantId).timeLookup(step);
  if (step.kind !== "Restore") return answer;
  // The restart breaks its own call. The rows after it tell where the database landed.
  await tenantMail(env, tenantId)
    .restart()
    .catch(() => {});
  return { ...answer, ...(await tenantMail(env, tenantId).timeLookup({ kind: "Rows" })) };
};

/**
 * What only the agent service token on dev may do: run the operator's count of /admin,
 * where that token is no person, and measure the lookup by time on its own mail database.
 */
export const serveDevMaintenance = async (
  request: Request,
  env: Env,
  path: string,
): Promise<Response> => {
  if (env.DEV_MAINTENANCE === undefined || request.method !== "POST") return notFound("Page");
  const result = await requireServiceTenant(request, env);
  if (!result.ok) {
    log.warn("access denied", { path, reason: result.reason });
    return unauthorized(result.reason);
  }
  const { tenantId } = result.tenant;
  if (tenantId !== env.AGENT_TENANT) {
    return apiError(403, "Forbidden", "Only the agent service token runs maintenance on dev");
  }
  if (path !== TIME_LOOKUP_PATH) return Response.json(await countRemovedMailboxes(env));
  const step = timeLookupStep.safeParse(await request.json().catch(() => undefined));
  if (!step.success) return apiError(400, "InvalidRequest", "Send one step of the measurement");
  return Response.json(await measure(env, tenantId, step.data));
};
