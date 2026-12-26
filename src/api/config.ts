import { env } from "cloudflare:workers";
import { readableClient } from "@remit/backend/providers-from-env";
import type { ApiConfig } from "@remit/backend/serve";
import { AccountService } from "@remit/domain-enums";
import { logger } from "@remit/logger";
import { createAccessTokenService, type ProviderList } from "@remit/mail-oauth-service";
import { API_PATH } from "@remit/mcp-server/app";
import { googleProvider } from "@remit/provider-google";
import { type MicrosoftOverrides, microsoftProvider } from "@remit/provider-microsoft";
import { z } from "zod";
import { commit } from "../commit";
import { CALENDAR_FEED_MAX_BYTES, TEXT_MEMORY_BYTES } from "./host-limits";
import { oauthCallbackPath } from "./paths";

const NO_UPDATE_CONTROL = "";

const mailServer = z.object({
  host: z.string(),
  port: z.number().int(),
  tls: z.boolean(),
  startTls: z.boolean(),
});

const overridesSchema = z.strictObject({
  tokenEndpoint: z.url().optional(),
  imapServer: mailServer.optional(),
  smtpServer: mailServer.optional(),
});

const microsoftOverrides = (): MicrosoftOverrides => {
  if (env.MSOAUTH_OVERRIDES === undefined) return {};
  const { tokenEndpoint, imapServer, smtpServer } = overridesSchema.parse(
    JSON.parse(env.MSOAUTH_OVERRIDES),
  );
  return {
    ...(tokenEndpoint !== undefined && { tokenEndpoint }),
    ...(imapServer !== undefined && { imapServer }),
    ...(smtpServer !== undefined && { smtpServer }),
  };
};

// Nobody can sign in at Google here. Reader reads the list to know what holds for an account there.
const google = googleProvider({});

const providers: ProviderList = async () => {
  const clientId = env.MSOAUTH_CLIENT_ID;
  const clientSecret = env.MSOAUTH_CLIENT_SECRET;
  const overrides = microsoftOverrides();
  if (clientId === undefined || clientSecret === undefined) {
    return [microsoftProvider({ overrides }), google];
  }
  const client = await readableClient("microsoft", async () => ({
    clientId,
    clientSecret: await clientSecret.get(),
    redirectUri: `${env.PUBLIC_ORIGIN}${oauthCallbackPath("microsoft")}`,
    services: Object.values(AccountService),
  }));
  return [microsoftProvider({ ...(client !== undefined && { client }), overrides }), google];
};

export const apiConfig: ApiConfig = {
  auth: { mode: "GatewayAuthorizer" },
  corsAllowedOrigins: [env.PUBLIC_ORIGIN],
  publicOrigin: env.PUBLIC_ORIGIN,
  contentDeliveryDomain: env.PUBLIC_ORIGIN,
  providers,
  selfUpdate: "Disabled",
  updateControlDir: NO_UPDATE_CONTROL,
  commit,
  responseValidation: "Skip",
  textMemoryBytes: TEXT_MEMORY_BYTES,
  calendarFeedMaxBytes: CALENDAR_FEED_MAX_BYTES,
};

/** The command line has no Access session, so the links it gets lead through its own door. */
export const COMMAND_LINE_ORIGIN = `${env.PUBLIC_ORIGIN}${API_PATH}`;
export const commandLineConfig: ApiConfig = {
  ...apiConfig,
  contentDeliveryDomain: COMMAND_LINE_ORIGIN,
};

export const accessTokens = createAccessTokenService(providers, logger);
