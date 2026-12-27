# Groovectl MCP

**English** | [简体中文](README.zh-CN.md)

Universal remote Discogs MCP Server on Cloudflare Workers using Stateless Streamable HTTP and OAuth 2.1, powered by `groovectl/core` and 100% official Discogs API endpoints (no website scraping). One deployment works across **Gemini (Web & App)**, **Claude (Web / Desktop / Mobile)**, **ChatGPT (Web & App)**, and local MCP clients.

> This project uses Discogs' API but is not affiliated with, sponsored, or endorsed by Discogs. "Discogs" is a trademark of Zink Media, LLC.

## Architecture Overview

Core business logic directly reuses the pure Web-standard **`groovectl/core`** subpath exported by the npm package **`groovectl`** (`^0.4.0`) — including `DiscogsClient`, domain `Service` modules, and Zod schemas — communicating exclusively with official Discogs API endpoints (`https://api.discogs.com`, or your optional self-hosted clean-IP relay).

```text
Gemini / Claude / ChatGPT / Local MCP Clients
          │  Streamable HTTP (POST /mcp) + OAuth 2.1 (PKCE + DCR + Refresh Token)
          ▼
Cloudflare Worker (`groovectl-mcp`)
  ├── /.well-known/oauth-protected-resource/mcp (RFC 9728)
  ├── /.well-known/oauth-authorization-server   (RFC 8414)
  ├── /oauth/register & /oauth/token            (RFC 7591 / OAuth 2.1, KV-backed grants)
  ├── /authorize                                (Personal passphrase consent page, constant-time check + browser-binding cookie)
  └── /mcp                                      (Stateless MCP Server: 15 Tools + 3 Prompts + built-in instructions)
          │
          └── groovectl/core  ──▶ https://api.discogs.com (100% official API, authenticated with Worker Secret `DISCOGS_TOKEN`)
```

## Quick Start

### 1. Install Dependencies

```bash
pnpm install
```

### 2. Local Development and Verification

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars and fill in your DISCOGS_TOKEN and a custom MCP_AUTH_PASSPHRASE

pnpm check   # typecheck + lint + format:check + vitest + wrangler dry-run
pnpm dev     # Start local server at http://localhost:8787
```

Visit `http://localhost:8787/health` to confirm the service is healthy.

## Deploy to Cloudflare Workers (Free Tier Compatible)

> Prerequisite: If your account is using Cloudflare Workers for the first time, open [Cloudflare Dashboard → Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers/workers-and-pages) once to initialize your `workers.dev` subdomain (otherwise the first deployment fails with `code 10007`). This project depends directly on the public npm package `groovectl@^0.4.0`, so you can deploy locally with `pnpm deploy` or connect it directly to Cloudflare Workers Builds.

### Step 1: Log in to Cloudflare and Create `OAUTH_KV`

```bash
pnpm exec wrangler login
pnpm exec wrangler kv namespace create OAUTH_KV
```

Copy [`wrangler.jsonc`](wrangler.jsonc) to `wrangler.local.jsonc` (already ignored by `.gitignore`) and replace `"id": "REPLACE_WITH_YOUR_OAUTH_KV_ID"` with the returned KV namespace `id` so personal resource IDs are not committed to a public repository.

### Step 2: Initial Worker Deployment

```bash
pnpm deploy:local   # Uses local wrangler.local.jsonc (run pnpm deploy instead if you edited wrangler.jsonc directly)
```

> Security note: Until `MCP_AUTH_PASSPHRASE` is configured, `/authorize` returns `503 Server Not Configured` and refuses all OAuth grants. This initial deployment creates the Worker instance on Cloudflare so you can configure Secrets next.

### Step 3: Configure Worker Secrets

```bash
pnpm exec wrangler secret put DISCOGS_TOKEN
pnpm exec wrangler secret put MCP_AUTH_PASSPHRASE
```

- `DISCOGS_TOKEN`: Your Discogs User Token (generated under Discogs → Settings → Developers).
- `MCP_AUTH_PASSPHRASE`: Your personal passphrase entered on the browser OAuth consent page (a random string of 16+ characters is recommended).
- Optional: If you attach a custom domain, pin `MCP_RESOURCE_URL` (for example, `"https://mcp.yourdomain.com/mcp"`) under `vars` in `wrangler.jsonc` (or `wrangler.local.jsonc`), then redeploy with `pnpm deploy` (or `pnpm deploy:local`).
- Optional: Set `DISCOGS_USERNAME` to explicitly specify your Discogs username and skip `/oauth/identity` lookups (when unset, the Worker resolves it automatically and caches the result in `OAUTH_KV` for 24 hours).

After deployment succeeds, you receive a URL such as `https://groovectl-mcp.<your-subdomain>.workers.dev`. Your remote MCP endpoint is:

```text
https://groovectl-mcp.<your-subdomain>.workers.dev/mcp
```

## Optional: Self-Hosted Clean-IP Egress Relay (Bypassing Shared Cloudflare IP Discogs 429s)

Some shared Cloudflare Workers egress IPs can trigger upstream HTTP `429` responses from `api.discogs.com` due to neighboring traffic on the same edge node. To forward Worker requests to the Discogs API through your own clean IP (such as a home machine or dedicated VPS), run the repository's built-in zero-dependency Node.js (`>= 24`) relay [`relay/discogs-relay.mjs`](relay/discogs-relay.mjs):

1. Start the relay on your local machine or VPS (binds only to `127.0.0.1:8788` by default, and enforces `DISCOGS_PROXY_SECRET` length `>= 16` at startup):

   ```bash
   DISCOGS_PROXY_SECRET="your_strong_secret_at_least_16_chars" \
     node relay/discogs-relay.mjs
   ```

   Local health check: `curl http://127.0.0.1:8788/healthz` returns `{"status":"ok","service":"groovectl-discogs-relay"}`.

2. Expose `127.0.0.1:8788` over a personal-use HTTPS endpoint (for example, `https://discogs-relay.your-domain.example`) using Cloudflare Tunnel (`cloudflared`) or an HTTPS reverse proxy.
   - If you do not have a custom domain, you can run the built-in Quick Tunnel supervisor script [`relay/run-quick-tunnel.mjs`](relay/run-quick-tunnel.mjs) (suitable for running as a managed daemon under macOS `launchd` or Linux `systemd`):

     ```bash
     node relay/run-quick-tunnel.mjs
     ```

     It starts the `127.0.0.1:8788` relay in the same process (reading or generating `~/.config/groovectl-relay/proxy.secret` with `0600` permissions), launches a `cloudflared` Quick Tunnel, waits until `/healthz` returns HTTP `200`, and automatically syncs `DISCOGS_PROXY_SECRET` and the latest `DISCOGS_API_BASE_URL` into Cloudflare Worker Secrets.

3. If you use a fixed domain with manual configuration, configure the relay URL and shared secret on the Cloudflare Worker side:

   ```bash
   pnpm exec wrangler secret put DISCOGS_PROXY_SECRET
   ```

   Then set the following in your untracked `wrangler.local.jsonc` (or Worker environment variables):
   - `DISCOGS_API_BASE_URL` (must use `https:`, with loopback `http:` allowed for local debugging; defaults to `https://api.discogs.com`)
   - `DISCOGS_USERNAME` (optional, further reduces `/oauth/identity` calls)

> Security safeguards: The Worker attaches the `X-Groovectl-Proxy-Secret` header only when `DISCOGS_API_BASE_URL` points to a non-default custom relay (never sent directly to `api.discogs.com`), and automatically redacts the secret from all error logs and tool responses. The relay forwards strictly to `https://api.discogs.com`, enforces constant-time secret verification, rejects protocol-relative paths and backslashes (SSRF protection), caps request bodies at `<= 1 MiB`, and strips proxy and session headers such as `Cookie`, `cf-*`, and `x-forwarded-*`.

## Client Setup Guide

Add a **Remote MCP Server** in any of the clients below using `https://groovectl-mcp.<your-subdomain>.workers.dev/mcp` as the URL and **OAuth** as the authentication method (discovery and Dynamic Client Registration happen automatically via `/.well-known/oauth-protected-resource`). On first connection, your browser redirects to `/authorize`; enter your `MCP_AUTH_PASSPHRASE` and click **Approve** to complete authorization and enable automatic renewal:

- **ChatGPT (Web & App)**: Settings → Connectors / Apps → Add MCP Server → enter the `/mcp` URL → sign in with OAuth.
- **Claude (Web / Desktop / Mobile)**: Settings → Connectors → Add custom connector → enter the `/mcp` URL → authorize with OAuth.
- **Gemini (Web & App)**: Open [gemini.google.com](https://gemini.google.com) → **Settings → Connected Apps → Custom apps → Add a custom app** (or test in Developer Mode at [gemini.google.com/devmode](https://gemini.google.com/devmode)), enter the `/mcp` URL, and complete OAuth authorization. Once connected, invoke it on both Web and App via `@<app-name>` (requires a personal Google account with Gemini Apps Activity enabled).
- **Local Debugging (MCP Inspector)**:

  ```bash
  npx @modelcontextprotocol/inspector
  ```

  Select **Streamable HTTP** and enter `http://localhost:8787/mcp` or your deployed `/mcp` URL.

## Tools and Prompts

### Read-Only Tools (10, all annotated with `readOnlyHint: true`)

| Tool                              | Purpose                                                                                                                                                                                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discogs_search`                  | Search Discogs by query, artist, release title, label, catalog number (`catno`), barcode (`barcode`), country, year, or format                                                                                                                                         |
| `discogs_release_get`             | Get complete pressing details for a specific release (format/weight/gatefold, labels and catalog numbers, pressing companies, matrix/runout and barcodes, tracklist, notes, community have/want/rating, lowest price, and number for sale)                             |
| `discogs_master_get`              | Fetch master metadata and filter/sort all pressing versions by country, format, label, and year (including community have/want counts)                                                                                                                                 |
| `discogs_artist_or_label`         | Inspect Artist or Label profiles and release catalogs                                                                                                                                                                                                                  |
| `discogs_collection_read`         | List collection folders and custom fields/options, check ownership of a release (`contains`), browse collection items (with local keyword filtering), and view collection value estimates                                                                              |
| `discogs_wantlist_read`           | Browse your wantlist (with local keyword filtering and bounded pagination)                                                                                                                                                                                             |
| `discogs_user_and_lists`          | View user profiles and curated lists (`profile` / `lists` / `list_get`)                                                                                                                                                                                                |
| `discogs_marketplace_pricing`     | Official API pricing: `stats` (lowest price, number for sale, `blockedFromSale`, and `marketplaceUrl` for manual browser lookup), `price_suggestions` (price suggestions by condition grade), and `fee` (seller fee estimate)                                          |
| `discogs_marketplace_browse`      | Official API reads: seller storefront inventory (`inventory`) and single-listing verification by Listing ID (`listing_get`). Discogs's official API does not expose per-release offer lists; use `stats` for `marketplaceUrl` to browse individual offers in a browser |
| `discogs_marketplace_orders_read` | View seller orders, order details, and order messages                                                                                                                                                                                                                  |

### Write Tools (5, all supporting `dryRun: true` previews)

| Tool                                | Purpose                                                                                                                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discogs_release_rating_write`      | Set (1–5 stars) or remove your personal rating on a release                                                                                                                  |
| `discogs_collection_write`          | Add, update, or remove collection copies; create, rename, or delete custom folders (protecting system folders `0` and `1`); set custom fields and notes                      |
| `discogs_wantlist_write`            | Add, update, or remove wantlist entries                                                                                                                                      |
| `discogs_marketplace_listing_write` | Create a listing (defaults to `Draft`), merge-update existing listings (preserving unchanged fields and requiring explicit status for `Sold`/`Expired`), or delete a listing |
| `discogs_marketplace_orders_write`  | Update seller order status or shipping amount, or send an order message                                                                                                      |

### Built-in Prompts (3)

- `identify_pressing`: Systematically identify an exact pressing using catalog numbers, barcodes, matrix/runout etchings, and master version filters
- `evaluate_market_deal`: Evaluate official market stats and condition-graded price suggestions, optionally verify a known Listing ID via the official API, and share the direct `marketplaceUrl` for manual browser lookup
- `audit_collection`: Audit collection folders, valuation, duplicates, and search across owned records

## Security and Boundaries

- **Single-user personal isolation**: All `/mcp` requests require a valid OAuth 2.1 Bearer Token (authorized by `discogs:read` / `discogs:write` scopes). The consent page enforces `@cloudflare/workers-oauth-provider` built-in single-use handles, a `__Host-` browser-binding cookie, KV active-session pre-checks, brute-force rate limiting (5 attempts per session / 15 failures globally returning `429`), strict CSP (`frame-ancestors 'none'`), `X-Frame-Options: DENY`, and SHA-256 constant-time passphrase verification.
- **Zero secret leakage**: `DISCOGS_TOKEN`, `MCP_AUTH_PASSPHRASE`, and `DISCOGS_PROXY_SECRET` are stored only in Cloudflare Worker Secrets, never committed to source control or returned to clients, and automatically redacted (`[REDACTED]`) in the error formatting layer.
- **100% official Discogs API**: Uses official Discogs API endpoints exclusively with zero website scraping. Because Discogs's official API does not expose per-release offer lists, `discogs_marketplace_pricing` (`stats`) returns `marketplaceUrl` for manual browser lookup and `discogs_marketplace_browse` (`listing_get`) verifies specific Listing IDs.
- **Explicit boundaries**: Does not scrape Discogs web pages; does not place orders, complete checkout, or modify shopping carts; does not convert currencies on its own; does not store historical prices; and does not run background polling or deal monitors.

## Groovectl Ecosystem

| Repository                                                            | Role                                                                                              |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [`groovectl`](https://github.com/ShiTuoCheng/groovectl)               | Discogs CLI and Web-standard TypeScript core (`groovectl/core`)                                   |
| [`groovectl-mcp`](https://github.com/ShiTuoCheng/groovectl-mcp)       | Remote Discogs MCP Server on Cloudflare Workers (Streamable HTTP + OAuth 2.1) _(this repository)_ |
| [`groovectl-skills`](https://github.com/ShiTuoCheng/groovectl-skills) | Agent Skill for operating `groovectl` via natural language                                        |

## License

Licensed under the [Apache License 2.0](LICENSE).
