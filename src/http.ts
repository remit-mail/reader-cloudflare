import type { ApiError } from "@remit/api-openapi-types";
import { API_BODY_MAX_BYTES } from "./api/host-limits";
import { errorKindOfCode, quotaRefusal } from "./error-kind";
import { annotateLog } from "./log";

export const withPartition = (response: Response, partitionKey: string): Response => {
  const copy = new Response(response.body, response);
  copy.headers.delete("X-Remit-Partition");
  if (response.ok) copy.headers.set("X-Remit-Partition", partitionKey);
  return copy;
};

interface TenantWork {
  readonly tenantMs: number;
  readonly tenantD1Queries: number;
}

// TenantMail tells the Worker in a header what its part of a request took, for
// the `http.response` line. A header may be absent, so the Worker also serves a
// tenant object that still runs the release before this one.
export const TENANT_WORK_HEADER = "x-remit-tenant-work";

export const withTenantWork = (response: Response, work: TenantWork): Response => {
  const copy = new Response(response.body, response);
  copy.headers.set(TENANT_WORK_HEADER, JSON.stringify(work));
  return copy;
};

export const tenantWorkOf = (response: Response): Partial<TenantWork> =>
  JSON.parse(response.headers.get(TENANT_WORK_HEADER) ?? "{}");

export const apiError = (
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response => {
  annotateLog({ errorKind: errorKindOfCode(status, code) });
  const body: ApiError = { code, message };
  return Response.json(body, { status, headers });
};

export const quotaExceeded = (reason: string): Response =>
  apiError(429, "request_refused", quotaRefusal(reason));

export const notFound = (what: string): Response => apiError(404, "NotFound", `${what} not found`);

export const unauthorized = (reason: string): Response =>
  apiError(401, "Unauthorized", `Sign in again: ${reason}`);

export const rateLimited = (periodSeconds: number): Response =>
  apiError(
    429,
    "RateLimited",
    `Too many requests for this account; try again in ${periodSeconds} seconds`,
    { "retry-after": String(periodSeconds) },
  );

export const lengthRequired = (what: string): Response =>
  apiError(411, "LengthRequired", `Send ${what} with a content-length header`);

export const payloadTooLarge = (what: string, maxBytes: number): Response =>
  apiError(413, "PayloadTooLarge", `${what} is larger than the ${maxBytes} byte limit`);

export const contentLengthOf = (request: Request): number | undefined => {
  const header = request.headers.get("content-length");
  if (header === null || !/^\d+$/.test(header)) return undefined;
  return Number(header);
};

export const refusedApiBody = (request: Request): Response | undefined => {
  if (request.body === null) return undefined;
  const size = contentLengthOf(request);
  if (size === undefined) return lengthRequired("an API request body");
  if (size > API_BODY_MAX_BYTES) return payloadTooLarge("An API request body", API_BODY_MAX_BYTES);
  return undefined;
};
