import type { ApiError } from "@remit/api-openapi-types";
import { API_BODY_MAX_BYTES } from "./api/host-limits";
import { errorKindOfCode, quotaRefusal } from "./error-kind";
import { annotateLog } from "./log";

export const CONNECTING_IP_HEADER = "cf-connecting-ip";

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

const TENANT_MS_HEADER = "x-remit-tenant-ms";
const TENANT_D1_QUERIES_HEADER = "x-remit-tenant-d1-queries";

// TenantMail tells the Worker in two headers what its part of a request took, for
// the `http.response` line. A tenant object that still runs the release before
// this one sends none.
export const withTenantWork = (response: Response, work: TenantWork): Response => {
  const copy = new Response(response.body, response);
  copy.headers.set(TENANT_MS_HEADER, String(work.tenantMs));
  copy.headers.set(TENANT_D1_QUERIES_HEADER, String(work.tenantD1Queries));
  return copy;
};

export const tenantWorkOf = ({ headers }: Response): TenantWork | undefined =>
  headers.has(TENANT_MS_HEADER)
    ? {
        tenantMs: Number(headers.get(TENANT_MS_HEADER)),
        tenantD1Queries: Number(headers.get(TENANT_D1_QUERIES_HEADER)),
      }
    : undefined;

export const dropTenantWork = (headers: Headers): void => {
  headers.delete(TENANT_MS_HEADER);
  headers.delete(TENANT_D1_QUERIES_HEADER);
};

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

/** The request with a body of at most `maxBytes`, or nothing. It reads a body that declares no size. */
export const withinBodyLimit = async (
  request: Request,
  maxBytes: number,
): Promise<Request | undefined> => {
  if (request.body === null) return request;
  const declared = contentLengthOf(request);
  if (declared !== undefined) return declared > maxBytes ? undefined : request;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return new Request(request, { body: new Blob(chunks) });
};

export const refusedApiBody = (request: Request): Response | undefined => {
  if (request.body === null) return undefined;
  const size = contentLengthOf(request);
  if (size === undefined) return lengthRequired("an API request body");
  if (size > API_BODY_MAX_BYTES) return payloadTooLarge("An API request body", API_BODY_MAX_BYTES);
  return undefined;
};
