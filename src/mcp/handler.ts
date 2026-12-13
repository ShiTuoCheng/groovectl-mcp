import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import type { Env } from "../env.js";
import {
  createDiscogsMcpServer,
  type DiscogsMcpServerOptions,
} from "./server.js";

/**
 * Stateless Streamable HTTP MCP handler for Cloudflare Workers.
 *
 * Each POST request gets a fresh McpServer + WebStandardStreamableHTTPServerTransport
 * (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) so requests can
 * land on any Workers isolate without Durable Objects or sticky sessions.
 */
export async function handleMcpRequest(
  request: Request,
  env: Pick<Env, "DISCOGS_TOKEN" | "MCP_AUTH_PASSPHRASE">,
  overrides: Partial<DiscogsMcpServerOptions> = {},
): Promise<Response> {
  if (request.method === "GET") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message:
            "Method not allowed: this stateless Streamable HTTP MCP server does not expose a standalone GET SSE stream.",
        },
        id: null,
      }),
      {
        status: 405,
        headers: {
          Allow: "POST, DELETE",
          "Content-Type": "application/json",
        },
      },
    );
  }

  const server = createDiscogsMcpServer({
    token: env.DISCOGS_TOKEN,
    extraSecretsToRedact: [env.MCP_AUTH_PASSPHRASE],
    ...overrides,
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
