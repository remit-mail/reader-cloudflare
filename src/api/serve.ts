import type { ConnectedApps } from "@remit/auth-service/connected-apps";
import type { RemitClient } from "@remit/backend/client";
import { handlers, publicHandlers } from "@remit/backend/handlers";
import {
  type AccessLine,
  type ApiConfig,
  type ApiRegistry,
  type DeleteSignIn,
  type HandlerIdentity,
  serveApi,
} from "@remit/backend/serve";
import { refuseQuota } from "../error-kind";
import type { QueueName } from "../queue/routing";
import { apiConfig } from "./config";
import { API_ROOT } from "./paths";

type Handlers = ApiRegistry<QueueName>["handlers"];

type Handler = NonNullable<Handlers[keyof Handlers]>;

const refusingQuota =
  (handler: Handler): Handler =>
  (context, ctx) =>
    handler(context, ctx).catch(refuseQuota);

const quotaRefusing = (registry: Handlers): Handlers =>
  Object.fromEntries(
    Object.entries(registry).flatMap(([operationId, handler]) =>
      handler === undefined ? [] : [[operationId, refusingQuota(handler)]],
    ),
  );

let served: ReturnType<typeof serveApi<QueueName>> | undefined;

const servedApi = (): ReturnType<typeof serveApi<QueueName>> => {
  served ??= serveApi<QueueName>({ handlers: quotaRefusing(handlers), publicHandlers });
  return served;
};

export const ANONYMOUS: HandlerIdentity = { kind: "anonymous" };

/** What only the signed-in person in the app gets, and no assistant or command line. */
export interface InApp {
  readonly connectedApps: ConnectedApps;
  readonly deleteSignIn: DeleteSignIn;
}

export const serveRequest = (
  request: Request,
  identity: HandlerIdentity,
  operator: boolean,
  client: RemitClient,
  correlationId: string,
  accessLine: AccessLine,
  inApp: InApp | null,
  config: ApiConfig = apiConfig,
): Promise<Response> => {
  const url = new URL(request.url);
  url.pathname = url.pathname.slice(API_ROOT.length);
  return servedApi().handleFetch(
    new Request(url, request),
    {
      config,
      accessLine,
      client: async () => client,
      identity: async () => identity,
      operator: async () => operator,
      connectedApps: async () => inApp?.connectedApps ?? null,
      deleteSignIn: inApp?.deleteSignIn ?? null,
    },
    correlationId,
  );
};
