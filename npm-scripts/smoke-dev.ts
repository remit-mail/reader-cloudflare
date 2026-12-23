import http from "node:http";
import https from "node:https";
import { setTimeout } from "node:timers/promises";
import {
  accountDetailOperationsDeleteAccount,
  calendarEventDetailOperationsDeleteCalendarEvent,
  calendarEventOperationsCreateCalendarEvent,
  calendarEventOperationsListCalendarEvents,
  calendarOperationsListCalendars,
  configOperationsGetConfig,
  outboxAttachmentOperationsCompleteOutboxAttachment,
  outboxDetailOperationsDeleteOutboxMessage,
  outboxDetailOperationsMintOutboxAttachment,
  outboxDetailOperationsUpdateOutboxMessage,
  outboxOperationsCreateOutboxMessage,
  outboxOperationsListOutboxMessages,
  sidebarOperationsListSidebar,
  unifiedThreadOperationsListAllThreads,
} from "@remit/api-http-client";
import PWA_ASSETS from "../src/pwa-assets.json";
import { accessHeaders, connect, must, succeeds } from "./dev-api.ts";
import {
  ACCOUNT,
  CALENDAR,
  DRAFTS,
  LABEL,
  MOVED_FROM_ACCOUNT,
  WEEKLY_SUMMARY,
} from "./dev-fixtures.ts";
import { fetchOnceServed } from "./host-ready.ts";
import { checkCalendarRefresh } from "./smoke-calendar.ts";
import { callMcp, callTool, MCP_PROTOCOL_VERSION, type McpCaller } from "./smoke-mcp.ts";

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const SMOKE_SUBJECT = "MCP smoke ";
// One mail may carry 25 MiB of files, and a From change holds one file in memory at a time.
const LARGE_FILE = Buffer.alloc(24 * 1024 * 1024, "smoke\n");
// Cloudflare finds a moment only approximately, so nothing changes this long around it.
const AROUND_MOMENT_MS = 15_000;

// fetch overwrites Sec-Fetch-Mode with its own mode (cors), so a real
// navigation goes through node:http. Like redirect: "manual", get never follows.
const navigate = (url: URL, headers: Record<string, string>) =>
  new Promise<{ status: number; type: string }>((resolve, reject) => {
    const { get } = url.protocol === "https:" ? https : http;
    get(url, { headers: { ...headers, "Sec-Fetch-Mode": "navigate" } }, (response) => {
      response.destroy();
      resolve({ status: response.statusCode ?? 0, type: response.headers["content-type"] ?? "" });
    }).on("error", reject);
  });

const iso = (ms: number): string => new Date(ms).toISOString().replace("Z", "+00:00");

const check = (step: string, ok: boolean, detail: string): void => {
  if (ok) {
    console.log(`${step}: ok`);
    return;
  }
  console.error(`${step}: ${detail}`);
  process.exit(1);
};

const started = Date.now();
const target = await connect();

const loginUrl = process.env.LOGIN_URL;
if (!loginUrl) {
  console.error("set LOGIN_URL to the dev login origin, https://<dev_login_hostname>");
  process.exit(1);
}
const discovery = await fetchOnceServed(
  new URL("/api/auth/.well-known/openid-configuration", loginUrl),
);
const issuer = discovery.ok ? ((await discovery.json()) as { issuer?: unknown }).issuer : undefined;
check(
  "login openid configuration",
  discovery.status === 200 && issuer === `${loginUrl}/api/auth`,
  `GET /api/auth/.well-known/openid-configuration answered ${discovery.status} with issuer ${String(issuer)}`,
);
const agentOnLogin = await fetch(new URL("/sign-in", loginUrl), {
  headers: accessHeaders(target),
  redirect: "manual",
});
check(
  "login refuses the agent token",
  agentOnLogin.status === 403,
  `GET /sign-in with the agent service token answered ${agentOnLogin.status}`,
);

const anonymous = await fetch(new URL("/api/config", target.appUrl), { redirect: "manual" });
check(
  "access refuses an anonymous call",
  anonymous.status === 302 || anonymous.status === 401 || anonymous.status === 403,
  `GET /api/config without a service token answered ${anonymous.status}`,
);

for (const [path, mime] of Object.entries(PWA_ASSETS)) {
  const response = await fetch(new URL(path, target.appUrl), { redirect: "manual" });
  check(
    `anonymous installation asset ${path}`,
    response.status === 200 &&
      response.headers.get("content-type")?.split(";")[0] === mime &&
      response.headers.get("cache-control") === "no-cache" &&
      response.headers.get("x-content-type-options") === "nosniff" &&
      (path !== "/sw.js" || response.headers.get("service-worker-allowed") === "/"),
    `GET ${path} answered ${response.status}: type=${response.headers.get("content-type")}, cache=${response.headers.get("cache-control")}, nosniff=${response.headers.get("x-content-type-options")}, scope=${response.headers.get("service-worker-allowed")}`,
  );
}

for (const path of ["/assets/pages.css", "/icons/missing.png", "/content/missing"]) {
  const response = await fetch(new URL(path, target.appUrl), { redirect: "manual" });
  check(
    `Access still protects ${path}`,
    response.status === 302 || response.status === 401 || response.status === 403,
    `GET ${path} without a service token answered ${response.status}`,
  );
}
const missingIcon = await navigate(
  new URL("/icons/missing.png", target.appUrl),
  accessHeaders(target),
);
check(
  "a missing icon is 404 instead of the web shell",
  missingIcon.status === 404 && !missingIcon.type.startsWith("text/html"),
  `GET /icons/missing.png answered ${missingIcon.status} ${missingIcon.type}`,
);

const authServer = await fetch(new URL("/.well-known/oauth-authorization-server", target.appUrl), {
  headers: accessHeaders(target),
  redirect: "manual",
});
const authServerType = authServer.headers.get("content-type") ?? "";
const authServerIssuer =
  authServer.ok && authServerType.includes("application/json")
    ? ((await authServer.json()) as { issuer?: unknown }).issuer
    : undefined;
check(
  "mcp authorization server metadata",
  authServer.status === 200 && typeof authServerIssuer === "string",
  `GET /.well-known/oauth-authorization-server answered ${authServer.status} ${authServerType} with issuer ${String(authServerIssuer)}`,
);

const mcpChallenge = await fetch(new URL("/mcp", target.appUrl), {
  method: "POST",
  headers: { ...accessHeaders(target), "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  redirect: "manual",
});
const challenge = mcpChallenge.headers.get("www-authenticate") ?? "";
check(
  "mcp refuses a call without a bearer",
  mcpChallenge.status === 401 && challenge.includes("resource_metadata"),
  `POST /mcp without a bearer answered ${mcpChallenge.status} with WWW-Authenticate ${JSON.stringify(challenge)}`,
);

const commandLine = await fetch(new URL("/mcp/api/sidebar", target.appUrl), { redirect: "manual" });
const commandLineChallenge = commandLine.headers.get("www-authenticate") ?? "";
check(
  "the command line reaches its door past Access, and is refused there without a token",
  commandLine.status === 401 &&
    commandLineChallenge.includes("/.well-known/oauth-protected-resource/mcp/api"),
  `GET /mcp/api/sidebar without a token answered ${commandLine.status} with WWW-Authenticate ${JSON.stringify(commandLineChallenge)}`,
);

let mcpCallId = 0;
const agentMcp: McpCaller = (method, params) =>
  callMcp(
    new URL("/api/mcp", target.appUrl),
    { ...accessHeaders(target), "mcp-protocol-version": MCP_PROTOCOL_VERSION },
    { id: ++mcpCallId, method, params },
  );

const initialized = await agentMcp("initialize", {
  protocolVersion: MCP_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: "smoke", version: "0" },
});
check(
  "mcp initializes for the agent token",
  initialized.status === 200 && initialized.body?.result?.serverInfo !== undefined,
  `POST /api/mcp initialize answered ${initialized.status} with result ${JSON.stringify(initialized.body?.result)}`,
);

const mcpTools = await agentMcp("tools/list");
const listedTools = mcpTools.body?.result?.tools;
const toolNames = Array.isArray(listedTools)
  ? listedTools.map((tool: { name?: unknown }) => tool.name)
  : [];
check(
  "mcp lists the mailbox and send tools",
  mcpTools.status === 200 &&
    toolNames.includes("list_mailboxes") &&
    toolNames.includes("send_outbox_message"),
  `POST /api/mcp tools/list answered ${mcpTools.status} with tools ${JSON.stringify(toolNames)}`,
);

const shell = await navigate(new URL("/calendar", target.appUrl), accessHeaders(target));
check(
  "web client shell",
  shell.status === 200 && shell.type.startsWith("text/html"),
  `GET /calendar answered ${shell.status} ${shell.type}`,
);

const threads = await must(
  "mail list",
  unifiedThreadOperationsListAllThreads({ query: { limit: 25 } }),
);
console.log(`  threads ${threads.items?.length ?? 0}`);
const sidebar = await must("sidebar", sidebarOperationsListSidebar());
check(
  "sidebar lists the seeded label",
  sidebar.items.some((row) => row.kind === "Label" && row.name === LABEL.name),
  `no label ${LABEL.name} in ${sidebar.items.length} rows`,
);
const outbox = await must("outbox list", outboxOperationsListOutboxMessages());
const subjects = new Set(outbox.items.map((item) => item.subject));
const missingDrafts = DRAFTS.filter((draft) => !subjects.has(draft.subject));
check(
  "seeded drafts",
  missingDrafts.length === 0,
  `missing ${missingDrafts.map((d) => d.subject).join(", ")}`,
);

for (const item of outbox.items.filter((item) => item.subject?.startsWith(SMOKE_SUBJECT))) {
  await callTool(agentMcp, "delete_outbox_message", { outboxMessageId: item.outboxMessageId });
}
const draft = await callTool(agentMcp, "create_outbox_message", {
  accountId: outbox.items[0]?.accountId,
  toAddresses: ["smoke@example.com"],
  subject: `${SMOKE_SUBJECT}${process.env.WORKERS_CI_COMMIT_SHA ?? started}`,
  textBody: "Never sent.\n",
});
const { outboxMessageId } = draft;
try {
  const attachment = await callTool(agentMcp, "mint_outbox_attachment", {
    outboxMessageId,
    filename: "smoke.txt",
    contentType: "text/plain",
    contentBase64: Buffer.from("smoke\n").toString("base64"),
  });
  await callTool(agentMcp, "complete_outbox_attachment", {
    outboxMessageId,
    outboxAttachmentId: attachment.outboxAttachmentId,
  });
} finally {
  await callTool(agentMcp, "delete_outbox_message", { outboxMessageId });
}

const { accounts } = await must("accounts", configOperationsGetConfig());
const accountOf = (email: string): string => {
  const account = accounts.find((item) => item.email === email);
  if (account !== undefined) return account.accountId;
  console.error(`account ${email} is missing; run npm run seed:dev`);
  process.exit(1);
};
const movedFrom = accountOf(MOVED_FROM_ACCOUNT.email);
const large = await must(
  "create draft with a large file",
  outboxOperationsCreateOutboxMessage({
    body: {
      accountId: movedFrom,
      toAddresses: ["smoke@example.com"],
      subject: `${SMOKE_SUBJECT}large file`,
      textBody: "Never sent.\n",
    },
  }),
);
const reserved = await must(
  "reserve the large file",
  outboxDetailOperationsMintOutboxAttachment({
    path: { outboxMessageId: large.outboxMessageId },
    body: { filename: "large.txt", contentType: "text/plain", sizeBytes: LARGE_FILE.length },
  }),
);
const uploaded = await fetch(new URL(reserved.uploadUrl, target.appUrl), {
  method: "PUT",
  headers: accessHeaders(target),
  body: LARGE_FILE,
});
check("upload the large file", uploaded.status === 204, `PUT answered ${uploaded.status}`);
await must(
  "complete the large file",
  outboxAttachmentOperationsCompleteOutboxAttachment({
    path: {
      outboxMessageId: large.outboxMessageId,
      outboxAttachmentId: reserved.outboxAttachmentId,
    },
  }),
);
const moved = await must(
  "change From of the draft",
  outboxDetailOperationsUpdateOutboxMessage({
    path: { outboxMessageId: large.outboxMessageId },
    body: { accountId: accountOf(ACCOUNT.email) },
  }),
);
const kept = await fetch(new URL(moved.attachments[0]?.contentUrl ?? "", target.appUrl), {
  headers: accessHeaders(target),
});
check(
  "the moved draft keeps its large file",
  moved.outboxMessageId !== large.outboxMessageId &&
    kept.status === 200 &&
    LARGE_FILE.equals(Buffer.from(await kept.arrayBuffer())),
  `the file at the new id answered ${kept.status}, or holds other bytes`,
);
await succeeds(
  "delete the moved draft",
  outboxDetailOperationsDeleteOutboxMessage({ path: { outboxMessageId: moved.outboxMessageId } }),
);
await succeeds(
  "remove the account the draft moved from",
  accountDetailOperationsDeleteAccount({ path: { accountId: movedFrom } }),
);

const calendars = await must("calendar list", calendarOperationsListCalendars());
const calendar = calendars.items.find((item) => item.urlSegment === CALENDAR.urlSegment);
if (calendar === undefined) {
  console.error(`calendar ${CALENDAR.urlSegment} is missing; run npm run seed:dev`);
  process.exit(1);
}

const weekStart = iso(started - 7 * DAY_MS);
const weekEnd = iso(started + 7 * DAY_MS);
const week = await must(
  "calendar week",
  calendarEventOperationsListCalendarEvents({
    query: { from: weekStart, to: weekEnd, calendarId: [calendar.calendarId] },
  }),
);
check(
  "calendar renders the weekly fixture",
  week.items.some((item) => item.summary === WEEKLY_SUMMARY),
  `no ${WEEKLY_SUMMARY} between ${weekStart} and ${weekEnd}`,
);

const summary = `Smoke ${process.env.WORKERS_CI_COMMIT_SHA ?? started}`;
const eventStart = Math.floor((started + DAY_MS) / HOUR_MS) * HOUR_MS;
const created = await must(
  "create event",
  calendarEventOperationsCreateCalendarEvent({
    body: {
      calendarId: calendar.calendarId,
      summary,
      start: iso(eventStart),
      end: iso(eventStart + HOUR_MS / 2),
    },
  }),
);
const listed = await must(
  "list created event",
  calendarEventOperationsListCalendarEvents({
    query: {
      from: iso(started),
      to: iso(started + 2 * DAY_MS),
      calendarObjectId: created.calendarObjectId,
    },
  }),
);
check(
  "created event lists",
  listed.items.some((item) => item.summary === summary),
  `${created.calendarObjectId} is not in the listing`,
);
await succeeds(
  "delete event",
  calendarEventDetailOperationsDeleteCalendarEvent({
    path: { calendarObjectId: created.calendarObjectId },
    query: { calendarId: calendar.calendarId, scope: "All" },
  }),
);

const post = async (path: string, body?: unknown): Promise<unknown> => {
  const response = await fetch(new URL(path, target.appUrl), {
    method: "POST",
    headers: { ...accessHeaders(target), "content-type": "application/json" },
    redirect: "manual",
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  check(path, response.status === 200, `POST ${path} answered ${response.status} ${text}`);
  return JSON.parse(text);
};
const writeDraft = async (label: string): Promise<string> => {
  const written = await callTool(agentMcp, "create_outbox_message", {
    accountId: accountOf(ACCOUNT.email),
    toAddresses: ["smoke@example.com"],
    subject: `${SMOKE_SUBJECT}restore ${label} ${started}`,
    textBody: "Never sent.\n",
  });
  return String(written.outboxMessageId);
};
const checkDrafts = async (step: string, there: string, gone: string): Promise<void> => {
  const { items } = await must("outbox list", outboxOperationsListOutboxMessages());
  const ids = items.map((item) => item.outboxMessageId);
  check(
    step,
    ids.includes(there) && !ids.includes(gone),
    `expected draft ${there} and not ${gone}, found ${ids.join(", ")}`,
  );
};

const draftA = await writeDraft("A");
await setTimeout(AROUND_MOMENT_MS);
const moment = new Date().toISOString();
await setTimeout(AROUND_MOMENT_MS);
await callTool(agentMcp, "delete_outbox_message", { outboxMessageId: draftA });
const draftB = await writeDraft("B");
const restored = (await post("/api/dev/mail-restore", { moment })) as { undoBookmark: string };
await checkDrafts("a restore puts the mail database back", draftA, draftB);
await post("/api/dev/mail-restore", { moment: restored.undoBookmark });
await checkDrafts("the undo bookmark undoes the restore", draftB, draftA);
await callTool(agentMcp, "delete_outbox_message", { outboxMessageId: draftB });

const count = (await post("/api/dev/removed-mailbox-count")) as {
  expected: number;
  missing: number;
};
check(
  "the count of removed mailboxes misses nobody",
  count.expected > 0 && count.missing === 0,
  `${count.missing} of ${count.expected} people are missing`,
);

await checkCalendarRefresh(target.appUrl);

console.log(`smoke:dev passed in ${Date.now() - started}ms`);
