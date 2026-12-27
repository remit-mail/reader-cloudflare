import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { MCP_OPERATOR_SCOPE, MCP_SCOPES } from "@remit/mcp-server/app";
import { accessEnvOf, readEnvFile } from "./env.mjs";
import { callMcp, callTool, MCP_PROTOCOL_VERSION } from "./smoke-mcp.ts";
import { PROD } from "./stages.mjs";

const check = (step, ok, detail) => {
  if (ok) {
    console.log(`${step}: ok`);
    return;
  }
  throw new Error(`${step}: ${detail}`);
};

const access = readEnvFile(accessEnvOf(PROD));
for (const name of ["APP_URL", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"]) {
  if (!access[name]) {
    console.error(`${accessEnvOf(PROD)} does not set ${name}; run npm run access-env:write`);
    process.exit(1);
  }
}

const authorizeOperator = async () => {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  await using server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const redirect = `http://127.0.0.1:${server.address().port}/callback`;
  const registered = await fetch(new URL("/auth/oauth2/register", access.APP_URL), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "smoke:operator",
      redirect_uris: [redirect],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    redirect: "manual",
  });
  check("register operator smoke client", registered.ok, `answered ${registered.status}`);
  const { client_id: clientId } = await registered.json();
  if (!clientId) throw new Error("Operator smoke client registration returned no client id");

  const authorize = new URL("/auth/oauth2/authorize", access.APP_URL);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    scope: [...MCP_SCOPES, MCP_OPERATOR_SCOPE].join(" "),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const code = await new Promise((resolve, reject) => {
    server.on("request", (request, response) => {
      const callback = URL.parse(request.url, redirect);
      if (
        request.method !== "GET" ||
        callback?.pathname !== "/callback" ||
        callback.searchParams.get("state") !== state
      ) {
        response.writeHead(400).end("Invalid authorization callback.");
        return;
      }
      const code = callback.searchParams.get("code");
      if (!code || callback.searchParams.has("error")) {
        response.writeHead(400).end("Operator authorization failed. Return to the terminal.");
        reject(new Error("Operator authorization returned no usable code"));
        return;
      }
      response.end("Authorization received. Return to the terminal.");
      resolve(code);
    });
    console.log(`Open this URL in your browser and tick the operator box:\n${authorize}`);
  });

  const exchanged = await fetch(new URL("/auth/oauth2/token", access.APP_URL), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: redirect,
      code,
      code_verifier: verifier,
    }),
    redirect: "manual",
  });
  check("exchange operator authorization code", exchanged.ok, `answered ${exchanged.status}`);
  const { access_token: token, scope } = await exchanged.json();
  check(
    "operator authorization granted",
    Boolean(token) && scope?.split(" ").includes(MCP_OPERATOR_SCOPE),
    "the token response must include an access token with the operator scope",
  );
  return token;
};

const operatorToken = await authorizeOperator();

let requestId = 0;
const mcp = (path, headers, method, params) =>
  callMcp(
    new URL(path, access.APP_URL),
    {
      ...headers,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    },
    { id: ++requestId, method, params },
  );

const operatorMcp = (method, params) =>
  mcp("/mcp", { authorization: `Bearer ${operatorToken}` }, method, params);

const agentHeaders = {
  "CF-Access-Client-Id": access.CF_ACCESS_CLIENT_ID,
  "CF-Access-Client-Secret": access.CF_ACCESS_CLIENT_SECRET,
};
const agentMcp = (method, params) => mcp("/api/mcp", agentHeaders, method, params);

const started = Date.now();

const initialized = await operatorMcp("initialize", {
  protocolVersion: MCP_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: "smoke:operator", version: "0" },
});
check(
  "operator MCP initialize",
  initialized.status === 200 && initialized.body?.result?.serverInfo !== undefined,
  `answered ${initialized.status} without server info`,
);

const toolNames = async (caller, step) => {
  const response = await caller("tools/list");
  const tools = response.body?.result?.tools;
  check(step, response.status === 200 && Array.isArray(tools), `answered ${response.status}`);
  return tools.map((tool) => tool.name);
};
const operatorToolNames = await toolNames(operatorMcp, "operator tools list");
const agentToolNames = await toolNames(agentMcp, "agent tools list");
const agentToolSet = new Set(agentToolNames);
const operatorOnlyNames = operatorToolNames.filter((name) => !agentToolSet.has(name));
check(
  "operator tools are distinct",
  operatorOnlyNames.includes("list_audit"),
  "operator tools have no list_audit of their own",
);
check(
  "agent excludes operator tools",
  operatorOnlyNames.every((name) => !agentToolSet.has(name)),
  "agent lists an operator-only tool",
);

// This server gives reader no audit log. It says so to an operator, and refuses anybody else first.
const { body } = await operatorMcp("tools/call", { name: "list_audit", arguments: {} });
const answer = body?.result?.content?.[0]?.text;
check(
  "operator may ask for the audit log",
  answer?.includes("People management is not configured") === true,
  `answered ${String(answer)}`,
);
const agentAudit = await fetch(new URL("/api/people/audit", access.APP_URL), {
  headers: agentHeaders,
  redirect: "manual",
});
check(
  "agent may not ask for the audit log",
  agentAudit.status === 403,
  `answered ${agentAudit.status}`,
);

await callTool(operatorMcp, "get_config");
await callTool(operatorMcp, "list_outbox_messages", { continuationToken: "" });
await callTool(operatorMcp, "list_calendars");

console.log(`smoke:operator passed in ${Date.now() - started}ms`);
