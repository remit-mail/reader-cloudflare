import { OutboxAttachmentService, storageUntilRemoved } from "@remit/mailbox-service";
import {
  authorizeUploadRequest,
  buildOutboxAttachmentKey,
  type StorageService,
  signStoragePath,
  UPLOAD_ROUTE_PREFIX,
  UPLOAD_URL_SIGNING_LABEL,
} from "@remit/storage-service";
import { RATE_LIMIT_PERIOD_SECONDS } from "../api/host-limits";
import { receiveUpload, type Upload } from "../content/upload";
import type { Env } from "../env";
import { apiError, notFound, rateLimited } from "../http";
import { annotateLog, log } from "../log";
import type { TenantRepositories } from "../mail/memory-mailbox-lock";
import { tenantMail } from "../stubs";
import { tenantOfAccountConfig } from "../tenant-directory";
import { isTenantDisabled } from "../tenant-email";

// An assistant uploads with no Access session, and Access bypasses all of /mcp/.
// The app's own uploads stay on UPLOAD_ROUTE_PREFIX, behind Access.
const MCP_UPLOAD_PREFIX = `/mcp${UPLOAD_ROUTE_PREFIX}`;

// Cloudflare's request logs keep the query string, but hide the value of a parameter
// whose name contains "token".
const SIGNATURE = "token";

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
      ...storageUntilRemoved(storage, mail.account),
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
          [SIGNATURE]: signStoragePath(
            await env.MCP_AUTH_SECRET.get(),
            UPLOAD_URL_SIGNING_LABEL,
            key,
            [expiresAt, sizeBytes],
          ),
        });
        return { uploadUrl: `${env.PUBLIC_ORIGIN}${MCP_UPLOAD_PREFIX}${key}?${query}` };
      },
    },
  });

const refusalOf =
  (env: Env, { searchParams }: URL) =>
  async ({ key, target, size }: Upload): Promise<Response | undefined> => {
    const link = authorizeUploadRequest({
      secret: await env.MCP_AUTH_SECRET.get(),
      relativePath: key,
      exp: searchParams.get("exp") ?? undefined,
      max: searchParams.get("max") ?? undefined,
      sig: searchParams.get(SIGNATURE) ?? undefined,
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
    if (size !== link.maxBytes) {
      return apiError(
        400,
        "SizeMismatch",
        `This upload link takes a file of ${link.maxBytes} bytes`,
      );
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
    return undefined;
  };

export const serveMcpUpload = (request: Request, env: Env): Promise<Response> =>
  receiveUpload(request, env, MCP_UPLOAD_PREFIX, refusalOf(env, new URL(request.url)));
