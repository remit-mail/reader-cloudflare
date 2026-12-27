import { env as testEnv } from "cloudflare:workers";
import type { createClient } from "@remit/api-http-client/client/index.js";
import { MCP_SCOPES } from "@remit/mcp-server/app";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { toolCall } from "../fixtures/mcp-tool-call";
import { inApp, ORIGIN, personAt, type SignIn, signIn, workerWith } from "../fixtures/sign-in";

const send = workerWith();

const bearer = ({ token }: SignIn) => ({ authorization: `Bearer ${token}` });

const appsOf = async (email: string) => {
  const response = await inApp(email, "GET", "/connected-apps");
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json<{ items: { clientId: string }[] }>()).items;
};

const clientIdsOf = async (email: string) => (await appsOf(email)).map(({ clientId }) => clientId);

/** Both calls, for the app with this id. */
const callsOn = ({ clientId }: SignIn) =>
  [
    ["GET", "/connected-apps"],
    ["DELETE", `/connected-apps/${clientId}`],
  ] as const;

describe("the signed-in person in the app", () => {
  it("sees the apps they connected, and disconnects one", async () => {
    const [me, other] = ["lister@remit.test", "neighbour@remit.test"];
    await personAt(me);
    await personAt(other);
    const assistant = await signIn(me, "/mcp", ["mail:read"]);
    const commandLine = await signIn(me, "/mcp/api", ["mail:read"]);
    const theirs = await signIn(other, "/mcp", ["mail:read"]);

    expect(await appsOf(me)).toEqual(
      [assistant, commandLine].map(({ clientId }, at) => ({
        clientId,
        name: `an app at ${["/mcp", "/mcp/api"][at]}`,
        permissions: [{ scope: "mail:read", description: expect.any(String) }],
        connectedAt: expect.any(Number),
      })),
    );
    expect(await clientIdsOf(other)).toEqual([theirs.clientId]);

    const calls = (app: SignIn) => send(toolCall("list_calendars", {}, bearer(app)));
    await inApp(me, "DELETE", `/connected-apps/${theirs.clientId}`);
    expect(await clientIdsOf(other)).toEqual([theirs.clientId]);
    expect((await calls(assistant)).status).toBe(200);

    await assistant.disconnect();
    expect(await clientIdsOf(me)).toEqual([commandLine.clientId]);
    expect((await calls(assistant)).status).toBe(401);
  });
});

describe("a connected app", () => {
  it("reaches neither call with its token, at any door", async () => {
    const me = "guarded@remit.test";
    await personAt(me);
    const assistant = await signIn(me, "/mcp", MCP_SCOPES);
    const commandLine = await signIn(me, "/mcp/api", MCP_SCOPES);
    // Without the stand-in for Access, as in production.
    const behindAccess = {
      ...(testEnv as unknown as Env),
      ACCESS_TEAM_DOMAIN: "remit.cloudflareaccess.test",
      ACCESS_AUD: "the app",
    };

    for (const [method, path] of callsOn(assistant)) {
      const through = (app: SignIn, root: string) =>
        new Request(`${ORIGIN}${root}${path}`, { method, headers: bearer(app) });
      expect((await send(through(commandLine, "/mcp/api"))).status).toBe(403);
      expect((await send(through(assistant, "/mcp/api"))).status).toBe(401);
      for (const app of [assistant, commandLine]) {
        expect((await worker.fetch(through(app, "/api"), behindAccess)).status).toBe(401);
      }
    }
    expect(await clientIdsOf(me)).toEqual([assistant.clientId, commandLine.clientId]);
  });

  it("has no tool for them, and the object hands no list to either kind of app", async () => {
    const me = "toolless@remit.test";
    const { accountConfigId, inObject, tenantId } = await personAt(me);
    const assistant = await signIn(me, "/mcp", MCP_SCOPES);
    const listed = await send(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          ...bearer(assistant),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const { result } = await listed.json<{ result: { tools: { name: string }[] } }>();
    const names = result.tools.map(({ name }) => name);
    expect(names).toContain("list_calendars");
    expect(names.filter((name) => /connected_app|disconnect_app/.test(name))).toEqual([]);

    // Behind the missing tools and the refusing door, the object hands the list to neither.
    const statuses = await inObject(async (stores) => {
      const object = stores as unknown as Pick<TenantMail, "commandLineApi"> & {
        apiClient(
          ...args: [string, string, boolean, string, null]
        ): ReturnType<typeof createClient>;
      };
      const client = object.apiClient(tenantId, me, false, "test", null);
      const identity = { kind: "user", accountConfigId, sub: tenantId, email: me } as const;
      const answers = [(await client.get({ url: "/calendars" })).response];
      for (const [method, path] of callsOn(assistant)) {
        answers.push((await client.request({ method, url: path })).response);
        const request = new Request(`${ORIGIN}/api${path}`, { method });
        answers.push(await object.commandLineApi(request, identity, "test"));
      }
      return answers.map((response) => response?.status);
    });
    expect(statuses).toEqual([200, 404, 404, 404, 404]);
    expect(await clientIdsOf(me)).toEqual([assistant.clientId]);
  });
});
