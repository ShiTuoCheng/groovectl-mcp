import {
  OAuthProvider,
  type OAuthResourceAuth,
} from "@cloudflare/workers-oauth-provider";

import { consentHandler } from "./auth/consent-handler.js";
import { redactSecrets } from "./discogs/runtime.js";
import type { Env } from "./env.js";
import { handleMcpRequest } from "./mcp/handler.js";

const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
const ONE_HOUR_SECONDS = 60 * 60;
const MAX_CACHED_PROVIDERS = 8;

const providerCache = new Map<string, OAuthProvider<Env>>();

function extractGrantedScopes(
  ctx: ExecutionContext,
): readonly string[] | undefined {
  const auth = (ctx as { auth?: OAuthResourceAuth }).auth;
  return Array.isArray(auth?.scope) ? auth.scope : undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

export function resolveCanonicalResourceUrl(
  request: Request,
  env: Pick<Env, "MCP_RESOURCE_URL">,
): string {
  if (
    typeof env.MCP_RESOURCE_URL === "string" &&
    env.MCP_RESOURCE_URL.trim().length > 0
  ) {
    const parsed = new URL(env.MCP_RESOURCE_URL.trim());
    return parsed.href;
  }
  const url = new URL(request.url);
  return `${url.origin}/mcp`;
}

export function createOAuthProvider(resourceUrl: string): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch: (request, env, ctx) => {
        const grantedScopes = extractGrantedScopes(ctx);
        return handleMcpRequest(
          request,
          env,
          grantedScopes === undefined ? {} : { grantedScopes },
        );
      },
    },
    defaultHandler: consentHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: ["discogs:read", "discogs:write"],
    requiredScopes: ["discogs:read", "discogs:write"],
    allowPrivateUseRedirectUris: true,
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: ONE_HOUR_SECONDS,
    refreshTokenTTL: THIRTY_DAYS_SECONDS,
    refreshTokenIdleTTL: THIRTY_DAYS_SECONDS,
    resourceMetadata: {
      resource: resourceUrl,
      resource_name: "groovectl-mcp (Discogs)",
      bearer_methods_supported: ["header"],
    },
  });
}

function getProviderForResource(resourceUrl: string): OAuthProvider<Env> {
  const cached = providerCache.get(resourceUrl);
  if (cached !== undefined) return cached;
  if (providerCache.size >= MAX_CACHED_PROVIDERS) {
    providerCache.clear();
  }
  const provider = createOAuthProvider(resourceUrl);
  providerCache.set(resourceUrl, provider);
  return provider;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    try {
      const resourceUrl = resolveCanonicalResourceUrl(request, env);
      const parsedResource = new URL(resourceUrl);
      if (
        parsedResource.protocol === "http:" &&
        !isLoopbackHost(parsedResource.hostname)
      ) {
        return Response.json(
          {
            error: "https_required",
            error_description: "HTTPS is required for non-loopback hosts.",
          },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
      const provider = getProviderForResource(resourceUrl);
      return await provider.fetch(request, env, ctx);
    } catch (error: unknown) {
      const message = redactSecrets(
        error instanceof Error ? error.message : "Unexpected Worker error",
        [env.DISCOGS_TOKEN, env.MCP_AUTH_PASSPHRASE, env.DISCOGS_PROXY_SECRET],
      );
      console.error(
        JSON.stringify({
          level: "error",
          event: "worker_unhandled_error",
          method: request.method,
          path: new URL(request.url).pathname,
          error: message,
        }),
      );
      return Response.json(
        { error: "internal_server_error" },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }
  },
} satisfies ExportedHandler<Env>;
