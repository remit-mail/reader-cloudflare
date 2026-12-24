import { env } from "cloudflare:workers";
import type { ApiConfig } from "@remit/backend/serve";
import { AccountService } from "@remit/domain-enums";
import { createAccessTokenService, type ProviderList } from "@remit/mail-oauth-service";
import { API_PATH } from "@remit/mcp-server/app";
import { type MicrosoftOverrides, microsoftProvider } from "@remit/provider-microsoft";
import { z } from "zod";
import { commit } from "../commit";
import { CALENDAR_FEED_MAX_BYTES, TEXT_MEMORY_BYTES } from "./host-limits";
import { MICROSOFT_OAUTH_CALLBACK } from "./paths";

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

const providers: ProviderList = async () => {
  const clientId = env.MSOAUTH_CLIENT_ID;
  const clientSecret = env.MSOAUTH_CLIENT_SECRET;
  const overrides = microsoftOverrides();
  if (clientId === undefined || clientSecret === undefined) {
    return [microsoftProvider({ overrides })];
  }
  return [
    microsoftProvider({
      client: {
        clientId,
        clientSecret: await clientSecret.get(),
        redirectUri: `${env.PUBLIC_ORIGIN}${MICROSOFT_OAUTH_CALLBACK}`,
        services: Object.values(AccountService),
      },
      overrides,
    }),
  ];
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

export const accessTokens = createAccessTokenService(providers);
