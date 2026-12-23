import { OutboxAttachmentService } from "@remit/mailbox-service";
import {
  authorizeUploadRequest,
  buildOutboxAttachmentKey,
  parseOutboxAttachmentKey,
  type StorageService,
  signStoragePath,
  UPLOAD_ROUTE_PREFIX,
  UPLOAD_URL_SIGNING_LABEL,
} from "@remit/storage-service";
import { RATE_LIMIT_PERIOD_SECONDS } from "../api/host-limits";
import type { Env } from "../env";
import { apiError, contentLengthOf, lengthRequired, notFound, rateLimited } from "../http";
import { annotateLog, log } from "../log";
import type { TenantRepositories } from "../mail/memory-mailbox-lock";
import { tenantMail } from "../stubs";
import { tenantOfAccountConfig } from "../tenant-directory";
import { isTenantDisabled } from "../tenant-email";

// An assistant uploads with no Access session, and Access bypasses all of /mcp/.
// The app's own uploads stay on UPLOAD_ROUTE_PREFIX, behind Access.
const MCP_UPLOAD_PREFIX = `/mcp${UPLOAD_ROUTE_PREFIX}`;

export const isMcpUploadPath = (path: string): boolean => path.startsWith(MCP_UPLOAD_PREFIX);

/** The attachments of a tenant, with upload links that carry their own permission. */
export const linkedAttachments = (
  env: Env,
  mail: TenantRepositories,
  storage: StorageService,
): OutboxAttachmentService =>
  new OutboxAttachmentService({
    outboxMessageService: mail.outboxMessage,
    outboxAttachmentService: mail.outboxAttachment,
    storage: {
      ...storage,
      createOutboxAttachmentUploadUrl: async ({ sizeBytes, expiresAt, ...target }) => {
        const key = buildOutboxAttachmentKey(
          target.accountConfigId,
          target.accountId,
          target.outboxMessageId,
          target.outboxAttachmentId,
        );
        const query = new URLSearchParams({
          exp: String(expiresAt),
          max: String(sizeBytes),
          sig: signStoragePath(await env.MCP_AUTH_SECRET.get(), UPLOAD_URL_SIGNING_LABEL, key, [
            expiresAt,
            sizeBytes,
          ]),
        });
        return { uploadUrl: `${env.PUBLIC_ORIGIN}${MCP_UPLOAD_PREFIX}${key}?${query}` };
      },
    },
  });

export const serveMcpUpload = async (request: Request, env: Env): Promise<Response> => {
  if (request.method !== "PUT") {
    return apiError(405, "MethodNotAllowed", "Upload an attachment with PUT", { Allow: "PUT" });
  }
  const { pathname, searchParams } = new URL(request.url);
  const key = pathname.slice(MCP_UPLOAD_PREFIX.length);
  const target = parseOutboxAttachmentKey(key);
  if (target === null) return notFound("Upload target");
  const link = authorizeUploadRequest({
    secret: await env.MCP_AUTH_SECRET.get(),
    relativePath: key,
    exp: searchParams.get("exp") ?? undefined,
    max: searchParams.get("max") ?? undefined,
    sig: searchParams.get("sig") ?? undefined,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (!link.authorized) {
    log.warn("mcp upload refused", { reason: link.reason });
    return apiError(
      link.status,
      "UploadLinkRefused",
      `This upload link is refused: ${link.reason}`,
    );
  }
  const size = contentLengthOf(request);
  if (size === undefined) return lengthRequired("an attachment upload");
  if (size !== link.maxBytes) {
    return apiError(400, "SizeMismatch", `This upload link takes a file of ${link.maxBytes} bytes`);
  }
  const { accountConfigId, outboxAttachmentId } = target;
  const tenantId = await tenantOfAccountConfig(env.DB, accountConfigId);
  if (tenantId === undefined) return notFound("Upload target");
  annotateLog({ tenantId });
  if (
    tenantId !== env.AGENT_TENANT &&
    (await isTenantDisabled(env.DB, env.LOGIN_OPERATOR, tenantId))
  ) {
    return apiError(403, "AccountDisabled", "The account is disabled");
  }
  const { success } = await env.TENANT_RATE_LIMIT.limit({ key: tenantId });
  if (!success) return rateLimited(RATE_LIMIT_PERIOD_SECONDS);
  if (!(await tenantMail(env, tenantId).awaitsUpload(accountConfigId, outboxAttachmentId))) {
    return apiError(409, "UploadNotExpected", "The draft no longer waits for this file");
  }
  await env.MAIL.put(key, request.body);
  return new Response(null, { status: 204 });
};
