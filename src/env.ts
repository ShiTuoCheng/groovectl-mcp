import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AuthProps {
  authorized: true;
  label: string;
}

export interface Env extends Cloudflare.Env {
  OAUTH_PROVIDER: OAuthHelpers;
  /** Personal Discogs User Token (set via `wrangler secret put DISCOGS_TOKEN`). */
  DISCOGS_TOKEN: string;
  /** Personal passphrase protecting the OAuth 2.1 browser consent page (set via `wrangler secret put MCP_AUTH_PASSPHRASE`). */
  MCP_AUTH_PASSPHRASE: string;
  /** Optional pinned canonical MCP resource URL, e.g. `https://groovectl-mcp.<subdomain>.workers.dev/mcp`. */
  MCP_RESOURCE_URL?: string;
  /** Optional custom Discogs API base URL (e.g. a clean-IP HTTPS relay or loopback HTTP relay). Defaults to `https://api.discogs.com`. */
  DISCOGS_API_BASE_URL?: string;
  /** Optional shared secret sent as `X-Groovectl-Proxy-Secret` ONLY when `DISCOGS_API_BASE_URL` points to a non-default custom base URL. */
  DISCOGS_PROXY_SECRET?: string;
  /** Optional explicit Discogs username override to skip `/oauth/identity` lookups. */
  DISCOGS_USERNAME?: string;
}
