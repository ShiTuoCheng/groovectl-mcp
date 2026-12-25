import {
  AppError,
  CollectionService,
  DatabaseService,
  DiscogsClient,
  MarketplaceService,
  UserService,
  WantlistService,
  type CollectionItem,
  type FetchLike,
  type WantlistItem,
} from "groovectl/core";
import { z } from "zod";

import { WorkersMarketplaceOffersReader } from "./offers.js";

export const DEFAULT_USER_AGENT =
  "GroovectlMCP/0.1.0 (+https://github.com/ShiTuoCheng/groovectl)";
export const DEFAULT_DISCOGS_API_BASE_URL = "https://api.discogs.com";
export const DISCOGS_PROXY_SECRET_HEADER = "X-Groovectl-Proxy-Secret";

const DEFAULT_DISCOGS_API_ORIGIN = new URL(
  DEFAULT_DISCOGS_API_BASE_URL,
).origin.toLowerCase();
const WORKERS_DEFAULT_TIMEOUT_MS = 12_000;
const WORKERS_DEFAULT_MAX_RETRIES = 1;
const WORKERS_DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 5_000;
const USERNAME_CACHE_KEY_PREFIX = "discogs-username:";
const USERNAME_CACHE_TTL_SECONDS = 86_400;

export interface ResolvedDiscogsBaseUrl {
  baseUrl: string;
  isCustom: boolean;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") {
    return true;
  }
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(lower);
  return (
    match !== null && match.slice(1).every((octet) => Number(octet) <= 255)
  );
}

/**
 * Validates and normalizes `DISCOGS_API_BASE_URL`.
 * Accepts `https:` URLs or loopback `http:` URLs, strips trailing slashes,
 * and rejects non-HTTPS remote URLs, userinfo, query strings, and fragments.
 */
export function resolveDiscogsApiBaseUrl(
  rawBaseUrl?: string,
): ResolvedDiscogsBaseUrl {
  if (rawBaseUrl === undefined || rawBaseUrl.trim().length === 0) {
    return { baseUrl: DEFAULT_DISCOGS_API_BASE_URL, isCustom: false };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_INVALID_BASE_URL",
      message: "DISCOGS_API_BASE_URL must be a valid absolute URL.",
    });
  }

  const allowedScheme =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
  if (!allowedScheme) {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_INVALID_BASE_URL",
      message:
        "DISCOGS_API_BASE_URL must use https: (or http: on a loopback host).",
    });
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_INVALID_BASE_URL",
      message: "DISCOGS_API_BASE_URL must not contain credentials.",
    });
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_INVALID_BASE_URL",
      message:
        "DISCOGS_API_BASE_URL must not contain a query string or fragment.",
    });
  }

  const normalized = parsed.href.replace(/\/+$/u, "");
  const isCustom = parsed.origin.toLowerCase() !== DEFAULT_DISCOGS_API_ORIGIN;
  return { baseUrl: normalized, isCustom };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function createDiscogsApiFetch(options: {
  baseFetch: FetchLike;
  customBaseUrl: string | undefined;
  proxySecret: string | undefined;
}): FetchLike {
  const { baseFetch, customBaseUrl, proxySecret } = options;
  const isCustomBaseUrl = customBaseUrl !== undefined;

  return async (input, init) => {
    const targetUrl =
      input instanceof URL
        ? input
        : new URL(input instanceof Request ? input.url : String(input));
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const shouldRewriteToRelay =
      isCustomBaseUrl &&
      targetUrl.origin.toLowerCase() === DEFAULT_DISCOGS_API_ORIGIN;

    let effectiveInput = input;
    let effectiveInit = init;
    if (shouldRewriteToRelay) {
      const rewrittenUrl = new URL(
        `${customBaseUrl}${targetUrl.pathname}${targetUrl.search}`,
      );
      if (input instanceof Request) {
        effectiveInput = new Request(rewrittenUrl, input);
      } else if (input instanceof URL) {
        effectiveInput = rewrittenUrl;
      } else {
        effectiveInput = rewrittenUrl.href;
      }

      if (proxySecret !== undefined) {
        const headers = new Headers(
          init?.headers ??
            (input instanceof Request ? input.headers : undefined),
        );
        headers.set(DISCOGS_PROXY_SECRET_HEADER, proxySecret);
        effectiveInit = { ...init, headers };
      }
    }

    const startedAt = Date.now();
    const response = await baseFetch(effectiveInput, effectiveInit);
    if (!response.ok) {
      console.warn(
        JSON.stringify({
          event: "discogs_upstream_error",
          method,
          path: targetUrl.pathname,
          status: response.status,
          durationMs: Date.now() - startedAt,
          ratelimit: response.headers.get("x-discogs-ratelimit"),
          ratelimitUsed: response.headers.get("x-discogs-ratelimit-used"),
          ratelimitRemaining: response.headers.get(
            "x-discogs-ratelimit-remaining",
          ),
          retryAfter: response.headers.get("retry-after"),
          cfMitigated: response.headers.get("cf-mitigated"),
          cfRay: response.headers.get("cf-ray"),
          server: response.headers.get("server"),
          contentType: response.headers.get("content-type"),
          viaProxy: shouldRewriteToRelay,
        }),
      );
    }
    return response;
  };
}

export interface DiscogsRuntimeOptions {
  token?: string;
  baseUrl?: string;
  proxySecret?: string;
  username?: string;
  kv?: Pick<KVNamespace, "get" | "put">;
  fetch?: FetchLike;
  marketplaceFetch?: FetchLike;
  timeoutMs?: number;
  maxRetries?: number;
  maxRateLimitWaitMs?: number;
  userAgent?: string;
}

export interface DiscogsRuntime {
  readonly client: DiscogsClient;
  readonly database: DatabaseService;
  readonly collection: CollectionService;
  readonly wantlist: WantlistService;
  readonly users: UserService;
  readonly marketplace: MarketplaceService;
  readonly offers: WorkersMarketplaceOffersReader;
  readonly hasToken: boolean;
  resolveUsername(explicitUsername?: string): Promise<string>;
}

export function createDiscogsRuntime(
  options: DiscogsRuntimeOptions,
): DiscogsRuntime {
  const token =
    options.token !== undefined && options.token.trim().length > 0
      ? options.token.trim()
      : undefined;
  const proxySecret =
    options.proxySecret !== undefined && options.proxySecret.trim().length > 0
      ? options.proxySecret.trim()
      : undefined;
  const configuredUsername =
    options.username !== undefined && options.username.trim().length > 0
      ? options.username.trim()
      : undefined;

  const { baseUrl, isCustom } = resolveDiscogsApiBaseUrl(options.baseUrl);
  const apiFetch = createDiscogsApiFetch({
    baseFetch: options.fetch ?? fetch,
    customBaseUrl: isCustom ? baseUrl : undefined,
    proxySecret,
  });

  // Always keep DiscogsClient pinned to https://api.discogs.com so its
  // pagination.urls.next origin guard continues to validate real Discogs next
  // links while apiFetch rewrites validated Discogs requests to the relay.
  const client = new DiscogsClient({
    baseUrl: DEFAULT_DISCOGS_API_BASE_URL,
    fetch: apiFetch,
    timeoutMs: options.timeoutMs ?? WORKERS_DEFAULT_TIMEOUT_MS,
    request: {
      maxRetries: options.maxRetries ?? WORKERS_DEFAULT_MAX_RETRIES,
      maxRateLimitWaitMs:
        options.maxRateLimitWaitMs ?? WORKERS_DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
    },
    ...(token === undefined ? {} : { token }),
    userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
  });

  let cachedUsername: string | undefined;

  return {
    client,
    database: new DatabaseService(client),
    collection: new CollectionService(client),
    wantlist: new WantlistService(client),
    users: new UserService(client),
    marketplace: new MarketplaceService(client),
    offers: new WorkersMarketplaceOffersReader({
      ...(options.marketplaceFetch === undefined
        ? options.fetch === undefined
          ? {}
          : { fetch: options.fetch }
        : { fetch: options.marketplaceFetch }),
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
    }),
    hasToken: token !== undefined,
    async resolveUsername(explicitUsername?: string): Promise<string> {
      if (
        explicitUsername !== undefined &&
        explicitUsername.trim().length > 0
      ) {
        return explicitUsername.trim();
      }
      if (configuredUsername !== undefined) {
        return configuredUsername;
      }
      if (token === undefined) {
        throw new AppError({
          kind: "auth_required",
          code: "GROOVECTL_AUTH_REQUIRED",
          message:
            "DISCOGS_TOKEN is not configured on this MCP server, so an authenticated username cannot be resolved.",
          remediation:
            "Configure the DISCOGS_TOKEN Cloudflare Worker secret via `wrangler secret put DISCOGS_TOKEN`, or pass an explicit public username for read-only operations.",
        });
      }
      if (cachedUsername !== undefined) {
        return cachedUsername;
      }

      let cacheKey: string | undefined;
      if (options.kv !== undefined) {
        try {
          cacheKey = `${USERNAME_CACHE_KEY_PREFIX}${await sha256Hex(token)}`;
          const kvValue = await options.kv.get(cacheKey);
          if (typeof kvValue === "string" && kvValue.trim().length > 0) {
            cachedUsername = kvValue.trim();
            return cachedUsername;
          }
        } catch {
          // Fail-open when KV read is unavailable.
        }
      }

      const identity = await client.getIdentity();
      cachedUsername = identity.username;

      if (options.kv !== undefined && cacheKey !== undefined) {
        await options.kv
          .put(cacheKey, cachedUsername, {
            expirationTtl: USERNAME_CACHE_TTL_SECONDS,
          })
          .catch(() => undefined);
      }

      return cachedUsername;
    },
  };
}

export interface BoundedScanOptions {
  limit?: number;
  perPage: number;
  maxPages?: number;
}

export interface BoundedScanResult<T> {
  items: T[];
  scanned: number;
  truncated: boolean;
  hasMore: boolean;
}

/**
 * Safely collects items from an async paginated generator while respecting
 * Cloudflare Workers outbound subrequest budgets and LLM context size.
 */
export async function collectBounded<T>(
  iterable: AsyncIterable<T>,
  options: BoundedScanOptions,
  predicate?: (item: T) => boolean,
): Promise<BoundedScanResult<T>> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const maxPages = Math.min(Math.max(options.maxPages ?? 15, 1), 20);
  const maxScanned = options.perPage * maxPages;
  const items: T[] = [];
  let scanned = 0;
  let truncated = false;

  for await (const item of iterable) {
    scanned += 1;
    if (predicate === undefined || predicate(item)) {
      if (items.length >= limit) {
        truncated = true;
        break;
      }
      items.push(item);
    }
    if (scanned >= maxScanned) {
      truncated = true;
      break;
    }
  }

  return {
    items,
    scanned,
    truncated,
    hasMore: truncated,
  };
}

export function matchesCollectionQuery(
  item: CollectionItem,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  const haystack = [
    item.title,
    ...item.artists,
    ...item.labels,
    ...item.catalogNumbers,
    ...item.formats,
    ...item.notes.map((note) => note.value),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export function matchesWantlistQuery(
  item: WantlistItem,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  const haystack = [
    item.title,
    ...item.artists,
    ...item.labels,
    ...item.catalogNumbers,
    ...item.formats,
    item.notes ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let output = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret.length >= 4) {
      output = output.replaceAll(secret, "[REDACTED]");
    }
  }
  return output;
}

export function formatToolError(
  error: unknown,
  secrets: readonly (string | undefined)[],
  context?: { operation?: string },
): Record<string, unknown> {
  if (error instanceof AppError) {
    let remediation = error.remediation;
    if (
      context?.operation === "price_suggestions" &&
      error.httpStatus === 404
    ) {
      remediation =
        "Discogs returned HTTP 404 for price suggestions. Either the release ID does not exist, or the Discogs account has not configured Seller Settings (which Discogs requires for /marketplace/price_suggestions).";
    }
    return {
      error: {
        code: error.code,
        kind: error.kind,
        message: redactSecrets(error.message, secrets),
        ...(error.httpStatus === undefined
          ? {}
          : { httpStatus: error.httpStatus }),
        ...(remediation === undefined
          ? {}
          : { remediation: redactSecrets(remediation, secrets) }),
      },
    };
  }

  if (error instanceof z.ZodError) {
    return {
      error: {
        code: "GROOVECTL_INVALID_ARGUMENTS",
        kind: "usage",
        message: redactSecrets(
          error.issues
            .map(
              (issue) => `${issue.path.join(".") || "input"}: ${issue.message}`,
            )
            .join("; "),
          secrets,
        ),
      },
    };
  }

  const message =
    error instanceof Error ? error.message : "An unexpected error occurred.";
  return {
    error: {
      code: "GROOVECTL_UNEXPECTED",
      kind: "upstream",
      message: redactSecrets(message, secrets),
    },
  };
}
