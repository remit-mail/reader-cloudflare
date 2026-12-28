import { env } from "cloudflare:workers";
import type { ApiConfig } from "@remit/backend/serve";
import { type LogBindings, type Logger, logger, normalizeLogArguments } from "@remit/logger";
import { createAccessTokenService, providersFromSettings } from "@remit/mail-oauth-service";
import { API_PATH } from "@remit/mcp-server/app";
import { commit } from "../commit";
import { messageOf } from "../error-kind";
import { providerPlugins } from "../providers";
import { CALENDAR_FEED_MAX_BYTES, TEXT_MEMORY_BYTES } from "./host-limits";

const NO_UPDATE_CONTROL = "";

// The log leaves out the message of an Error, because it can hold a folder or an address. Here only
// the message says why a client can't be read, and no plugin or store puts a value of the client in it.
const saysWhy: Pick<Logger, "error"> = {
  error: (first: LogBindings | string, second?: LogBindings | string) => {
    const [fields, message] = normalizeLogArguments(first, second);
    logger.error({ ...fields, error: messageOf(fields.error) }, message);
  },
};

const providers = providersFromSettings(providerPlugins, env, saysWhy);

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
