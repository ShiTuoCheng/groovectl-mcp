import {
  AppError,
  gradeRank,
  mediaGrades,
  parseMarketplacePage,
  type FetchLike,
  type MarketplaceCurrency,
  type MarketplaceOffer,
  type MarketplaceOfferSort,
  type MediaGrade,
} from "groovectl/core";

export interface WorkersOfferOptions {
  page?: number;
  perPage?: number;
  all?: boolean;
  limit?: number;
  maxPages?: number;
  sort?: MarketplaceOfferSort;
  shipsFrom?: string;
  currency?: MarketplaceCurrency;
  minMedia?: MediaGrade;
  minSleeve?: MediaGrade;
  maxPrice?: number;
  minSellerRating?: number;
  includeUnavailable?: boolean;
}

export interface MarketplaceOffersResult {
  items: MarketplaceOffer[];
  pagination: {
    page: number;
    perPage: number;
    pagesFetched: number;
    returned: number;
    totalOffers: number;
    hasMore: boolean;
    truncated: boolean;
  };
  meta: {
    source: "website_best_effort";
    apiVerified: false;
    note: string;
  };
}

const sortQueryValues: Record<MarketplaceOfferSort, string> = {
  "price-asc": "price,asc",
  "price-desc": "price,desc",
  "listed-desc": "listed,desc",
  "listed-asc": "listed,asc",
  "condition-desc": "condition,desc",
  "condition-asc": "condition,asc",
};

const MAX_HTML_BYTES = 10 * 1024 * 1024;
const DEFAULT_PER_PAGE = 25;
const DEFAULT_ALL_LIMIT = 100;
const DEFAULT_MAX_PAGES = 10;
const HARD_MAX_PAGES = 20;

/**
 * Pure Web-standard Marketplace website offer reader for Cloudflare Workers.
 *
 * Uses native Web `fetch` + `TextDecoder` and reuses `parseMarketplacePage`
 * from `groovectl/core`. Never sends Discogs API tokens, cookies, automatic
 * redirects, or retries.
 */
export class WorkersMarketplaceOffersReader {
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(options: { fetch?: FetchLike; timeoutMs?: number } = {}) {
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
  }

  async list(
    releaseId: number,
    options: WorkersOfferOptions = {},
  ): Promise<MarketplaceOffersResult> {
    if (options.maxPrice !== undefined && options.currency === undefined) {
      throw new AppError({
        kind: "usage",
        code: "GROOVECTL_CURRENCY_REQUIRED",
        message: "Filtering by maxPrice requires specifying currency.",
        remediation:
          "Pass a Discogs currency code (e.g. USD, GBP, EUR) alongside maxPrice; never mix currencies.",
      });
    }
    if (options.all === true && options.page !== undefined) {
      throw new AppError({
        kind: "usage",
        code: "GROOVECTL_CONFLICTING_PAGINATION",
        message: "Do not combine page with all=true.",
        remediation:
          "Use either page for a single page or all=true (with optional limit) to scan from page 1.",
      });
    }

    const { shipsFrom: rawShipsFrom, ...restOptions } = options;
    const normalizedShipsFrom =
      rawShipsFrom !== undefined && rawShipsFrom.trim().length > 0
        ? rawShipsFrom.trim()
        : undefined;
    const normalizedOptions: WorkersOfferOptions = {
      ...restOptions,
      ...(normalizedShipsFrom === undefined
        ? {}
        : { shipsFrom: normalizedShipsFrom }),
    };

    const perPage = options.perPage ?? DEFAULT_PER_PAGE;
    const startPage = options.page ?? 1;
    const limit =
      options.limit ?? (options.all === true ? DEFAULT_ALL_LIMIT : undefined);
    const maxPages =
      options.all === true
        ? Math.min(options.maxPages ?? DEFAULT_MAX_PAGES, HARD_MAX_PAGES)
        : 1;

    let page = startPage;
    let previousEnd = 0;
    let totalOffers = 0;
    let pagesFetched = 0;
    let truncated = false;
    let hasMore = false;
    const seen = new Set<number>();
    const items: MarketplaceOffer[] = [];

    for (let fetched = 0; fetched < maxPages; fetched += 1) {
      const url = new URL(
        `https://www.discogs.com/sell/release/${String(releaseId)}`,
      );
      url.searchParams.set("page", String(page));
      url.searchParams.set("limit", String(perPage));
      url.searchParams.set(
        "sort",
        sortQueryValues[options.sort ?? "price-asc"],
      );
      if (normalizedShipsFrom !== undefined) {
        url.searchParams.set("ships_from", normalizedShipsFrom);
      }
      url.searchParams.set("_pjax", "#pjax_container");

      const html = await this.#readWeb(url);
      pagesFetched += 1;

      const parsed = parseMarketplacePage(html, releaseId, url.href, "web");
      if (
        (fetched > 0 && parsed.start !== previousEnd + 1) ||
        (parsed.total > 0 && parsed.start !== (page - 1) * perPage + 1)
      ) {
        throw new AppError({
          kind: "upstream",
          code: "GROOVECTL_PAGINATION_INVALID",
          message: "Marketplace pagination repeated or skipped results.",
        });
      }

      totalOffers = parsed.total;
      let hitLimit = false;
      let remainingMatchesInPage = false;
      for (let index = 0; index < parsed.items.length; index += 1) {
        const item = parsed.items[index];
        if (item === undefined) continue;
        if (seen.has(item.id)) {
          throw new AppError({
            kind: "upstream",
            code: "GROOVECTL_PAGINATION_INVALID",
            message: "Marketplace pagination repeated an offer.",
          });
        }
        seen.add(item.id);
        if (matches(item, normalizedOptions)) {
          items.push(item);
          if (limit !== undefined && items.length >= limit) {
            hitLimit = true;
            remainingMatchesInPage = parsed.items
              .slice(index + 1)
              .some((candidate) => matches(candidate, normalizedOptions));
            break;
          }
        }
      }

      previousEnd = parsed.end;
      const reachedEnd = parsed.end >= parsed.total;
      if (hitLimit) {
        hasMore = !reachedEnd || remainingMatchesInPage;
        truncated = hasMore;
        break;
      }
      if (reachedEnd) {
        hasMore = false;
        break;
      }
      if (options.all !== true) {
        hasMore = true;
        break;
      }
      if (fetched + 1 >= maxPages) {
        hasMore = true;
        truncated = true;
        break;
      }
      page += 1;
    }

    return {
      items,
      pagination: {
        page: startPage,
        perPage,
        pagesFetched,
        returned: items.length,
        totalOffers,
        hasMore,
        truncated,
      },
      meta: {
        source: "website_best_effort",
        apiVerified: false,
        note: "Best-effort website read (not API-verified). Shipping text is unverified and excluded from item prices. Use discogs_marketplace_browse with action='listing_get' for an API check on shortlisted offers.",
      },
    };
  }

  async #readWeb(url: URL): Promise<string> {
    try {
      // Website reads must never receive the API token, cookies, or automatic redirects.
      const response = await this.#fetch(url, {
        headers: {
          "User-Agent": "GroovectlMCP Marketplace reader",
          Accept: "text/html",
          "Accept-Language": "en",
          "X-PJAX": "true",
          "X-PJAX-Container": "#pjax_container",
        },
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });

      if (!response.ok) {
        await response.body?.cancel();
        throw new AppError({
          kind:
            response.status === 403
              ? "forbidden"
              : response.status === 429
                ? "rate_limited"
                : response.status === 404
                  ? "not_found"
                  : "upstream",
          code:
            response.status === 403
              ? "GROOVECTL_MARKETPLACE_WEB_BLOCKED"
              : response.status === 429
                ? "GROOVECTL_RATE_LIMITED"
                : response.status === 404
                  ? "GROOVECTL_NOT_FOUND"
                  : "GROOVECTL_MARKETPLACE_WEB_ERROR",
          message: `Discogs Marketplace returned HTTP ${String(response.status)}.`,
          remediation:
            response.status === 403
              ? "Website reads are best-effort and Discogs blocked this request. Do not retry in loops or attempt to bypass challenges; fall back to official API tools (discogs_marketplace_pricing stats/price_suggestions or discogs_marketplace_browse listing_get)."
              : "No retry was attempted.",
          httpStatus: response.status,
        });
      }

      if (
        !response.headers
          .get("content-type")
          ?.toLowerCase()
          .includes("text/html")
      ) {
        await response.body?.cancel();
        throw new AppError({
          kind: "upstream",
          code: "GROOVECTL_MARKETPLACE_PAGE_INVALID",
          message: "Discogs did not return an HTML page.",
        });
      }

      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_HTML_BYTES) {
        await response.body?.cancel();
        throw tooLarge();
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new AppError({
          kind: "upstream",
          code: "GROOVECTL_MARKETPLACE_PAGE_INVALID",
          message: "Discogs returned an empty response.",
        });
      }

      const chunks: Uint8Array[] = [];
      let totalSize = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          totalSize += chunk.value.byteLength;
          if (totalSize > MAX_HTML_BYTES) throw tooLarge();
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }

      return decodeUtf8(chunks, totalSize);
    } catch (cause: unknown) {
      if (cause instanceof AppError) throw cause;
      throw new AppError({
        kind: "network",
        code: "GROOVECTL_NETWORK_ERROR",
        message:
          "The Marketplace website request failed; no retry was attempted.",
        cause,
      });
    }
  }
}

function decodeUtf8(chunks: readonly Uint8Array[], totalSize: number): string {
  const combined = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

function matches(
  item: MarketplaceOffer,
  options: WorkersOfferOptions,
): boolean {
  return (
    (options.includeUnavailable === true ||
      item.availability !== "unavailable") &&
    (options.shipsFrom === undefined ||
      item.shipsFrom?.toLowerCase() === options.shipsFrom.toLowerCase()) &&
    (options.currency === undefined ||
      item.price.currency === options.currency) &&
    (options.maxPrice === undefined || item.price.value <= options.maxPrice) &&
    (options.minMedia === undefined ||
      gradeRank(item.condition) >= gradeRankFor(options.minMedia)) &&
    (options.minSleeve === undefined ||
      gradeRank(item.sleeveCondition) >= gradeRankFor(options.minSleeve)) &&
    (options.minSellerRating === undefined ||
      (item.seller.rating !== null &&
        item.seller.rating >= options.minSellerRating))
  );
}

function gradeRankFor(grade: MediaGrade): number {
  return mediaGrades.indexOf(grade);
}

function tooLarge(): AppError {
  return new AppError({
    kind: "usage",
    code: "GROOVECTL_HTML_TOO_LARGE",
    message: "Marketplace HTML response exceeds the 10 MiB limit.",
  });
}
