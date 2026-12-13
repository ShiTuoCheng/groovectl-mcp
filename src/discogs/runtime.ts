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

const WORKERS_DEFAULT_TIMEOUT_MS = 12_000;
const WORKERS_DEFAULT_MAX_RETRIES = 1;
const WORKERS_DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 5_000;

export interface DiscogsRuntimeOptions {
  token?: string;
  baseUrl?: string;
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

  const client = new DiscogsClient({
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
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
      if (cachedUsername === undefined) {
        const identity = await client.getIdentity();
        cachedUsername = identity.username;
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
