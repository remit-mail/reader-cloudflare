import { OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES } from "@remit/mailbox-service";
import {
  type ParsedOutboxAttachmentKey,
  parseOutboxAttachmentKey,
  UPLOAD_ROUTE_PREFIX,
} from "@remit/storage-service";
import { and, eq, isNull } from "drizzle-orm";
import type { Tenant } from "../access";
import { openAppDb } from "../db/client";
import { accounts } from "../db/schema";
import type { Env } from "../env";
import { apiError, contentLengthOf, lengthRequired, notFound, payloadTooLarge } from "../http";

export const isUploadPath = (path: string): boolean => path.startsWith(UPLOAD_ROUTE_PREFIX);

export interface Upload {
  readonly key: string;
  readonly target: ParsedOutboxAttachmentKey;
  readonly size: number;
}

const isAccountThere = async (binding: D1Database, accountId: string): Promise<boolean> => {
  const [account] = await openAppDb(binding)
    .select({ accountId: accounts.accountId })
    .from(accounts)
    .where(and(eq(accounts.accountId, accountId), isNull(accounts.deletedAt)));
  return account !== undefined;
};

/** Stores the file a request carries, unless `refusalOf` answers why it may not. */
export const receiveUpload = async (
  request: Request,
  env: Env,
  prefix: string,
  refusalOf: (upload: Upload) => Promise<Response | undefined>,
): Promise<Response> => {
  if (request.method !== "PUT") {
    return apiError(405, "MethodNotAllowed", "Upload an attachment with PUT", { Allow: "PUT" });
  }
  const key = new URL(request.url).pathname.slice(prefix.length);
  const target = parseOutboxAttachmentKey(key);
  if (target === null) return notFound("Upload target");
  const size = contentLengthOf(request);
  if (size === undefined) return lengthRequired("an attachment upload");
  if (size > OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES) {
    return payloadTooLarge("An attachment upload", OUTBOX_ATTACHMENT_MAX_TOTAL_BYTES);
  }
  const refusal = await refusalOf({ key, target, size });
  if (refusal !== undefined) return refusal;
  const contentType = request.headers.get("content-type");
  // R2 checks the condition as it commits, so of two uploads at once one is kept, and
  // no late one replaces a file the draft already holds. One that broke off left nothing.
  const stored = await env.MAIL.put(key, request.body, {
    onlyIf: new Headers({ "if-none-match": "*" }),
    ...(contentType !== null && { httpMetadata: { contentType } }),
  });
  if (stored === null) {
    return apiError(409, "AlreadyUploaded", "This file is uploaded already; complete it");
  }
  // A removal takes the files that were there when it marked the account.
  if (!(await isAccountThere(env.DB, target.accountId))) {
    await env.MAIL.delete(key);
    return notFound("Upload target");
  }
  return new Response(null, { status: 204 });
};

export const serveUpload = (request: Request, env: Env, tenant: Tenant): Promise<Response> =>
  receiveUpload(request, env, UPLOAD_ROUTE_PREFIX, async ({ target }) =>
    target.accountConfigId === tenant.accountConfigId ? undefined : notFound("Upload target"),
  );
