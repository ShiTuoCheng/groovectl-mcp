import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import type { Env } from "../env.js";
import {
  createDiscogsMcpServer,
  type DiscogsMcpServerOptions,
} from "./server.js";

function parseQuality(params: readonly string[]): number {
  for (const param of params) {
    const [rawKey, rawVal] = param.split("=");
    if (rawKey?.trim() === "q" && rawVal !== undefined) {
      const parsed = Number.parseFloat(rawVal.trim());
      return Number.isFinite(parsed) ? parsed : 1;
    }
  }
  return 1;
}

function acceptsJsonMediaType(rawAccept: string | null): boolean {
  if (rawAccept === null || rawAccept.trim().length === 0) {
    return true;
  }

  let jsonQ: number | undefined;
  let appWildcardQ: number | undefined;
  let anyWildcardQ: number | undefined;

  for (const rawEntry of rawAccept.split(",")) {
    const parts = rawEntry.trim().toLowerCase().split(";");
    const mediaType = parts[0]?.trim() ?? "";
    if (mediaType.length === 0) continue;
    const q = parseQuality(parts.slice(1));
    if (mediaType === "application/json") {
      jsonQ = jsonQ === undefined ? q : Math.max(jsonQ, q);
    } else if (mediaType === "application/*") {
      appWildcardQ = appWildcardQ === undefined ? q : Math.max(appWildcardQ, q);
    } else if (mediaType === "*/*") {
      anyWildcardQ = anyWildcardQ === undefined ? q : Math.max(anyWildcardQ, q);
    }
  }

  if (jsonQ !== undefined) return jsonQ > 0;
  if (appWildcardQ !== undefined) return appWildcardQ > 0;
  if (anyWildcardQ !== undefined) return anyWildcardQ > 0;
  return false;
}

// Since this stateless transport always answers POST requests with JSON
// (`enableJsonResponse: true`), normalize JSON-compatible `Accept` headers
// (missing, `*/*`, `application/*`, or `application/json` without
// `text/event-stream`) so stricter MCP SDK checks do not return HTTP 406.
// Explicit non-JSON `Accept` values (e.g. `text/plain` or `text/event-stream`
// alone) remain untouched and still fail with 406.
function normalizePostAcceptRequest(request: Request): Request {
  if (request.method !== "POST") return request;
  const rawAccept = request.headers.get("accept");
  if (
    rawAccept !== null &&
    rawAccept.includes("application/json") &&
    rawAccept.includes("text/event-stream")
  ) {
    return request;
  }
  if (!acceptsJsonMediaType(rawAccept)) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set("Accept", "application/json, text/event-stream");
  return new Request(request, { headers });
}

/**
 * Stateless Streamable HTTP MCP handler for Cloudflare Workers.
 *
 * Each POST request gets a fresh McpServer + WebStandardStreamableHTTPServerTransport
 * (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) so requests can
 * land on any Workers isolate without Durable Objects or sticky sessions.
 */
export async function handleMcpRequest(
  request: Request,
  env: Pick<
    Env,
    | "DISCOGS_TOKEN"
    | "MCP_AUTH_PASSPHRASE"
    | "DISCOGS_API_BASE_URL"
    | "DISCOGS_PROXY_SECRET"
    | "DISCOGS_USERNAME"
  > & { OAUTH_KV?: Pick<KVNamespace, "get" | "put"> },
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
    ...(env.DISCOGS_API_BASE_URL === undefined
      ? {}
      : { baseUrl: env.DISCOGS_API_BASE_URL }),
    ...(env.DISCOGS_PROXY_SECRET === undefined
      ? {}
      : { proxySecret: env.DISCOGS_PROXY_SECRET }),
    ...(env.DISCOGS_USERNAME === undefined
      ? {}
      : { username: env.DISCOGS_USERNAME }),
    ...(env.OAUTH_KV === undefined ? {} : { kv: env.OAUTH_KV }),
    extraSecretsToRedact: [env.MCP_AUTH_PASSPHRASE, env.DISCOGS_PROXY_SECRET],
    ...overrides,
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(normalizePostAcceptRequest(request));
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
