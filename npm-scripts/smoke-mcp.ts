export const MCP_PROTOCOL_VERSION = "2025-06-18";

interface McpMessage {
  readonly result?: Record<string, unknown>;
}

interface McpResponse {
  readonly status: number;
  readonly body: McpMessage | undefined;
}

export const callMcp = async (
  url: URL,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<McpResponse> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    redirect: "manual",
  });
  const text = await response.text();
  const data = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
    : text;
  return {
    status: response.status,
    body: data === undefined || data === "" ? undefined : (JSON.parse(data) as McpMessage),
  };
};

export type McpCaller = (method: string, params?: Record<string, unknown>) => Promise<McpResponse>;

export const callTool = async (
  caller: McpCaller,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> => {
  const response = await caller("tools/call", { name, arguments: args });
  const result = response.body?.result;
  const content = result?.content as readonly { type?: string; text?: string }[] | undefined;
  const text = content?.find((part) => part.type === "text")?.text;
  if (response.status !== 200 || result?.isError === true || typeof text !== "string") {
    throw new Error(`${name}: answered ${response.status} with result ${JSON.stringify(result)}`);
  }
  console.log(`${name}: ok`);
  return JSON.parse(text) as Record<string, unknown>;
};
