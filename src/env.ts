import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AuthProps {
  authorized: true;
  label: string;
}

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  /** Personal Discogs User Token (set via `wrangler secret put DISCOGS_TOKEN`). */
  DISCOGS_TOKEN: string;
  /** Personal passphrase protecting the OAuth 2.1 browser consent page (set via `wrangler secret put MCP_AUTH_PASSPHRASE`). */
  MCP_AUTH_PASSPHRASE: string;
  /** Optional pinned canonical MCP resource URL, e.g. `https://groovectl-mcp.<subdomain>.workers.dev/mcp`. */
  MCP_RESOURCE_URL?: string;
}
