import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  AppError,
  marketplaceCurrencies,
  marketplaceInventorySorts,
  marketplaceListingStatuses,
  marketplaceOfferSorts,
  marketplaceOrderSorts,
  mediaGrades,
  normalizeMediaCondition,
  normalizeSleeveCondition,
  type MarketplaceListingWritePayload,
} from "groovectl/core";
import { z } from "zod";

import {
  collectBounded,
  createDiscogsRuntime,
  formatToolError,
  matchesCollectionQuery,
  matchesWantlistQuery,
  type DiscogsRuntime,
  type DiscogsRuntimeOptions,
} from "../discogs/runtime.js";
import {
  GROOVECTL_MCP_INSTRUCTIONS,
  registerDiscogsPrompts,
} from "./instructions.js";

export const MCP_SERVER_NAME = "groovectl-mcp";
export const MCP_SERVER_VERSION = "0.1.0";

export interface DiscogsMcpServerOptions extends DiscogsRuntimeOptions {
  /** Additional secret values (e.g. MCP_AUTH_PASSPHRASE) to redact if ever present in errors. */
  extraSecretsToRedact?: readonly (string | undefined)[];
  /** OAuth scopes granted to the caller (`ctx.auth.scope`). When provided, write tools require `discogs:write`. */
  grantedScopes?: readonly string[];
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const currencyEnum = z.enum(marketplaceCurrencies);
const mediaGradeEnum = z.enum(mediaGrades);
const offerSortEnum = z.enum(marketplaceOfferSorts);
const inventorySortEnum = z.enum(marketplaceInventorySorts);
const listingStatusEnum = z.enum(marketplaceListingStatuses);
const orderSortEnum = z.enum(marketplaceOrderSorts);
const sortOrderEnum = z.enum(["asc", "desc"]);

function jsonResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(
  error: unknown,
  secrets: readonly (string | undefined)[],
  context?: { operation?: string },
): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(formatToolError(error, secrets, context), null, 2),
      },
    ],
  };
}

function requirePositiveInt(
  value: number | undefined,
  fieldName: string,
): number {
  if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_MISSING_ARGUMENT",
      message: `${fieldName} is required and must be a positive integer.`,
    });
  }
  return value;
}

function assertOptionalPositiveNumber(
  value: number | undefined,
  fieldName: string,
): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_INVALID_ARGUMENTS",
      message: `${fieldName} must be a positive number.`,
    });
  }
}

function requireNonEmptyString(
  value: string | undefined,
  fieldName: string,
): string {
  if (value === undefined || value.trim().length === 0) {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_MISSING_ARGUMENT",
      message: `${fieldName} is required and cannot be empty.`,
    });
  }
  return value.trim();
}

function assertNotConflictingPagination(
  all: boolean | undefined,
  page: number | undefined,
): void {
  if (all === true && page !== undefined) {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_CONFLICTING_PAGINATION",
      message: "Do not combine page with all=true.",
      remediation:
        "Use either page for a single page or all=true (with optional limit) to scan from page 1.",
    });
  }
}

function sliceSinglePage<T>(
  items: readonly T[],
  page: number,
  perPage: number,
  limit: number | undefined,
  scannedOnPage?: number,
): {
  items: T[];
  pagination: {
    mode: "page";
    page: number;
    perPage: number;
    returned: number;
    scannedOnPage?: number;
    hasMore: boolean;
    truncated: boolean;
  };
} {
  const effectiveRawCount = scannedOnPage ?? items.length;
  const sliced =
    limit !== undefined && items.length > limit
      ? items.slice(0, limit)
      : [...items];
  const truncated = limit !== undefined && items.length > limit;
  return {
    items: sliced,
    pagination: {
      mode: "page",
      page,
      perPage,
      returned: sliced.length,
      ...(scannedOnPage === undefined ? {} : { scannedOnPage }),
      hasMore: truncated || effectiveRawCount >= perPage,
      truncated,
    },
  };
}

function optionalTrimmedString(
  value: string | undefined,
  fieldName: string,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new AppError({
      kind: "usage",
      code: "GROOVECTL_MISSING_ARGUMENT",
      message: `${fieldName} cannot be empty or whitespace.`,
    });
  }
  return trimmed;
}

export function createDiscogsMcpServer(
  options: DiscogsMcpServerOptions,
): McpServer {
  const runtime: DiscogsRuntime = createDiscogsRuntime(options);
  const secrets: readonly (string | undefined)[] = [
    options.token,
    options.proxySecret,
    ...(options.extraSecretsToRedact ?? []),
  ];

  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      instructions: GROOVECTL_MCP_INSTRUCTIONS,
    },
  );

  registerDiscogsPrompts(server);

  const runTool = async (
    handler: () => Promise<unknown>,
    context?: { operation?: string; requireWrite?: boolean },
  ): Promise<CallToolResult> => {
    try {
      if (options.grantedScopes !== undefined) {
        if (context?.requireWrite === true) {
          if (!options.grantedScopes.includes("discogs:write")) {
            throw new AppError({
              kind: "forbidden",
              code: "GROOVECTL_INSUFFICIENT_SCOPE",
              message:
                "This OAuth token does not include the 'discogs:write' scope.",
              remediation:
                "Re-authorize the MCP client with 'discogs:write' scope to run write operations.",
            });
          }
        } else if (
          !options.grantedScopes.includes("discogs:read") &&
          !options.grantedScopes.includes("discogs:write")
        ) {
          throw new AppError({
            kind: "forbidden",
            code: "GROOVECTL_INSUFFICIENT_SCOPE",
            message:
              "This OAuth token does not include the 'discogs:read' scope.",
            remediation:
              "Re-authorize the MCP client with 'discogs:read' scope to read Discogs data.",
          });
        }
      }
      return jsonResult(await handler());
    } catch (error: unknown) {
      return errorResult(error, secrets, context);
    }
  };

  // 1. discogs_search
  server.registerTool(
    "discogs_search",
    {
      title: "Search Discogs Database",
      description:
        "Search Discogs releases, masters, artists, or labels using free-text or structured filters (artist, title, catno, barcode, label, country, year, format, genre, style). Requires DISCOGS_TOKEN.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        q: z.string().optional().describe("General free-text search query."),
        type: z
          .enum(["release", "master", "artist", "label"])
          .optional()
          .describe("Restrict results to one entity type."),
        title: z
          .string()
          .optional()
          .describe("Combined 'Artist - Title' search string."),
        releaseTitle: z.string().optional().describe("Release title filter."),
        artist: z.string().optional().describe("Artist name filter."),
        anv: z.string().optional().describe("Artist Name Variation filter."),
        credit: z
          .string()
          .optional()
          .describe("Credit filter (e.g. mastering engineer, producer)."),
        label: z.string().optional().describe("Record label filter."),
        catno: z.string().optional().describe("Catalog number filter."),
        barcode: z.string().optional().describe("Barcode filter."),
        country: z.string().optional().describe("Release country filter."),
        year: z.string().optional().describe("Release year filter."),
        format: z
          .string()
          .optional()
          .describe("Media format filter (e.g. Vinyl, LP, CD, Album)."),
        genre: z.string().optional().describe("Genre filter."),
        style: z.string().optional().describe("Style filter."),
        track: z.string().optional().describe("Track title filter."),
        submitter: z.string().optional().describe("Submitter username filter."),
        contributor: z
          .string()
          .optional()
          .describe("Contributor username filter."),
        page: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Page number (1-based). Do not combine with all=true."),
        perPage: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Results per page (default 25, max 100)."),
        all: z
          .boolean()
          .optional()
          .describe(
            "Scan multiple pages starting from page 1 (bounded by limit and subrequest safety cap).",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe(
            "Max items to return when all=true (default 100, max 500).",
          ),
      },
    },
    async (args) =>
      runTool(async () => {
        assertNotConflictingPagination(args.all, args.page);
        const searchCriteria = [
          args.q,
          args.title,
          args.releaseTitle,
          args.artist,
          args.anv,
          args.credit,
          args.label,
          args.catno,
          args.barcode,
          args.country,
          args.year,
          args.format,
          args.genre,
          args.style,
          args.track,
          args.submitter,
          args.contributor,
        ];
        if (
          !searchCriteria.some(
            (value) => value !== undefined && value.trim().length > 0,
          )
        ) {
          throw new AppError({
            kind: "usage",
            code: "GROOVECTL_MISSING_ARGUMENT",
            message:
              "Provide q or at least one search filter (such as artist, releaseTitle, catno, barcode, label, country, year, or format).",
          });
        }
        const perPage = args.perPage ?? 25;
        const params = {
          ...(args.q === undefined ? {} : { q: args.q }),
          ...(args.type === undefined ? {} : { type: args.type }),
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.releaseTitle === undefined
            ? {}
            : { release_title: args.releaseTitle }),
          ...(args.artist === undefined ? {} : { artist: args.artist }),
          ...(args.anv === undefined ? {} : { anv: args.anv }),
          ...(args.credit === undefined ? {} : { credit: args.credit }),
          ...(args.label === undefined ? {} : { label: args.label }),
          ...(args.catno === undefined ? {} : { catno: args.catno }),
          ...(args.barcode === undefined ? {} : { barcode: args.barcode }),
          ...(args.country === undefined ? {} : { country: args.country }),
          ...(args.year === undefined ? {} : { year: args.year }),
          ...(args.format === undefined ? {} : { format: args.format }),
          ...(args.genre === undefined ? {} : { genre: args.genre }),
          ...(args.style === undefined ? {} : { style: args.style }),
          ...(args.track === undefined ? {} : { track: args.track }),
          ...(args.submitter === undefined
            ? {}
            : { submitter: args.submitter }),
          ...(args.contributor === undefined
            ? {}
            : { contributor: args.contributor }),
          per_page: perPage,
        };

        if (args.all === true) {
          const scan = await collectBounded(
            runtime.database.searchAll(params),
            {
              ...(args.limit === undefined ? {} : { limit: args.limit }),
              perPage,
            },
          );
          return {
            items: scan.items,
            pagination: {
              mode: "all",
              perPage,
              returned: scan.items.length,
              scanned: scan.scanned,
              hasMore: scan.hasMore,
              truncated: scan.truncated,
            },
          };
        }

        const page = args.page ?? 1;
        const items = await runtime.database.search({ ...params, page });
        return sliceSinglePage(items, page, perPage, args.limit);
      }),
  );

  // 2. discogs_release_get
  server.registerTool(
    "discogs_release_get",
    {
      title: "Get Discogs Release Pressing Details",
      description:
        "Fetch full details for a specific Discogs Release ID: formats/qty/text (e.g. 180g, Gatefold), labels & catalog numbers, companies, barcodes & matrix/runout identifiers, tracklist, notes, community have/want/rating, lowestPrice, and numForSale.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        releaseId: z
          .number()
          .int()
          .min(1)
          .describe("Numeric Discogs Release ID (not a Master ID)."),
        currency: currencyEnum
          .optional()
          .describe("Optional currency for lowestPrice (e.g. USD, GBP, EUR)."),
        includeCommunityRating: z
          .boolean()
          .optional()
          .describe("Also call the dedicated community rating endpoint."),
        includeMyRating: z
          .boolean()
          .optional()
          .describe(
            "Also fetch the authenticated user's rating for this release.",
          ),
      },
    },
    async (args) =>
      runTool(async () => {
        const release = await runtime.database.getRelease(
          args.releaseId,
          args.currency,
        );
        const communityRating =
          args.includeCommunityRating === true
            ? await runtime.database.getReleaseCommunityRating(args.releaseId)
            : undefined;
        let myRating = undefined;
        if (args.includeMyRating === true) {
          const username = await runtime.resolveUsername();
          myRating = await runtime.database.getReleaseUserRating(
            args.releaseId,
            username,
          );
        }
        return {
          release,
          ...(communityRating === undefined ? {} : { communityRating }),
          ...(myRating === undefined ? {} : { myRating }),
        };
      }),
  );

  // 3. discogs_master_get
  server.registerTool(
    "discogs_master_get",
    {
      title: "Get Discogs Master and Filtered Versions",
      description:
        "Fetch a Discogs Master release and/or filter and sort its Versions (editions/pressings) with server-side filters (country, mediaFormat, label, released) and community have/want counts.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        masterId: z
          .number()
          .int()
          .min(1)
          .describe("Numeric Discogs Master ID."),
        includeMaster: z
          .boolean()
          .optional()
          .describe("Include master metadata (default true)."),
        includeVersions: z
          .boolean()
          .optional()
          .describe("Include filtered master versions list (default true)."),
        country: z.string().optional().describe("Filter versions by country."),
        mediaFormat: z
          .string()
          .optional()
          .describe("Filter versions by format (e.g. Vinyl, LP, CD)."),
        label: z.string().optional().describe("Filter versions by label."),
        released: z
          .string()
          .optional()
          .describe("Filter versions by release year (e.g. '1971')."),
        sort: z
          .enum(["released", "title", "format", "label", "catno", "country"])
          .optional()
          .describe("Server-side sort field for versions."),
        sortOrder: sortOrderEnum
          .optional()
          .describe("Sort direction ('asc' or 'desc')."),
        page: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Versions page number (1-based)."),
        perPage: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Versions per page (default 50, max 100)."),
        all: z
          .boolean()
          .optional()
          .describe("Scan multiple pages of versions (bounded by limit)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Max versions when all=true (default 100, max 500)."),
      },
    },
    async (args) =>
      runTool(async () => {
        assertNotConflictingPagination(args.all, args.page);
        const includeMaster = args.includeMaster ?? true;
        const includeVersions = args.includeVersions ?? true;
        if (!includeMaster && !includeVersions) {
          throw new AppError({
            kind: "usage",
            code: "GROOVECTL_MISSING_ARGUMENT",
            message:
              "At least one of includeMaster or includeVersions must be true.",
          });
        }
        const master = includeMaster
          ? await runtime.database.getMaster(args.masterId)
          : undefined;

        if (!includeVersions) {
          return { master };
        }

        const perPage = args.perPage ?? 50;
        const versionParams = {
          ...(args.country === undefined ? {} : { country: args.country }),
          ...(args.mediaFormat === undefined
            ? {}
            : { format: args.mediaFormat }),
          ...(args.label === undefined ? {} : { label: args.label }),
          ...(args.released === undefined ? {} : { released: args.released }),
          ...(args.sort === undefined ? {} : { sort: args.sort }),
          ...(args.sortOrder === undefined
            ? {}
            : { sort_order: args.sortOrder }),
          per_page: perPage,
        };

        if (args.all === true) {
          const scan = await collectBounded(
            runtime.database.getMasterVersionsAll(args.masterId, versionParams),
            {
              ...(args.limit === undefined ? {} : { limit: args.limit }),
              perPage,
            },
          );
          return {
            ...(master === undefined ? {} : { master }),
            versions: scan.items,
            pagination: {
              mode: "all",
              perPage,
              returned: scan.items.length,
              scanned: scan.scanned,
              hasMore: scan.hasMore,
              truncated: scan.truncated,
            },
          };
        }

        const page = args.page ?? 1;
        const versions = await runtime.database.getMasterVersions(
          args.masterId,
          { ...versionParams, page },
        );
        const paged = sliceSinglePage(versions, page, perPage, args.limit);
        return {
          ...(master === undefined ? {} : { master }),
          versions: paged.items,
          pagination: paged.pagination,
        };
      }),
  );

  // 4. discogs_artist_or_label
  server.registerTool(
    "discogs_artist_or_label",
    {
      title: "Get Discogs Artist or Label",
      description:
        "Inspect a Discogs Artist or Label profile and optionally list its releases.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        entity: z.enum(["artist", "label"]).describe("Entity type to inspect."),
        id: z.number().int().min(1).describe("Numeric Artist ID or Label ID."),
        includeDetails: z
          .boolean()
          .optional()
          .describe("Include artist/label profile metadata (default true)."),
        includeReleases: z
          .boolean()
          .optional()
          .describe("Include paginated releases for this artist or label."),
        sort: z
          .enum(["year", "title", "format"])
          .optional()
          .describe("Sort field for artist releases (ignored for labels)."),
        sortOrder: sortOrderEnum
          .optional()
          .describe("Sort direction for artist releases ('asc' or 'desc')."),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
        all: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        assertNotConflictingPagination(args.all, args.page);
        const includeDetails = args.includeDetails ?? true;
        const includeReleases = args.includeReleases ?? false;
        if (!includeDetails && !includeReleases) {
          throw new AppError({
            kind: "usage",
            code: "GROOVECTL_MISSING_ARGUMENT",
            message:
              "At least one of includeDetails or includeReleases must be true.",
          });
        }
        const perPage = args.perPage ?? 50;

        if (args.entity === "artist") {
          const artist = includeDetails
            ? await runtime.database.getArtist(args.id)
            : undefined;
          if (!includeReleases) return { artist };

          const releaseParams = {
            ...(args.sort === undefined ? {} : { sort: args.sort }),
            ...(args.sortOrder === undefined
              ? {}
              : { sort_order: args.sortOrder }),
            per_page: perPage,
          };
          if (args.all === true) {
            const scan = await collectBounded(
              runtime.database.getArtistReleasesAll(args.id, releaseParams),
              {
                ...(args.limit === undefined ? {} : { limit: args.limit }),
                perPage,
              },
            );
            return {
              ...(artist === undefined ? {} : { artist }),
              releases: scan.items,
              pagination: {
                mode: "all",
                perPage,
                returned: scan.items.length,
                scanned: scan.scanned,
                hasMore: scan.hasMore,
                truncated: scan.truncated,
              },
            };
          }
          const page = args.page ?? 1;
          const releases = await runtime.database.getArtistReleases(args.id, {
            ...releaseParams,
            page,
          });
          const paged = sliceSinglePage(releases, page, perPage, args.limit);
          return {
            ...(artist === undefined ? {} : { artist }),
            releases: paged.items,
            pagination: paged.pagination,
          };
        }

        const label = includeDetails
          ? await runtime.database.getLabel(args.id)
          : undefined;
        if (!includeReleases) return { label };

        if (args.all === true) {
          const scan = await collectBounded(
            runtime.database.getLabelReleasesAll(args.id, {
              per_page: perPage,
            }),
            {
              ...(args.limit === undefined ? {} : { limit: args.limit }),
              perPage,
            },
          );
          return {
            ...(label === undefined ? {} : { label }),
            releases: scan.items,
            pagination: {
              mode: "all",
              perPage,
              returned: scan.items.length,
              scanned: scan.scanned,
              hasMore: scan.hasMore,
              truncated: scan.truncated,
            },
          };
        }
        const page = args.page ?? 1;
        const releases = await runtime.database.getLabelReleases(args.id, {
          page,
          per_page: perPage,
        });
        const paged = sliceSinglePage(releases, page, perPage, args.limit);
        return {
          ...(label === undefined ? {} : { label }),
          releases: paged.items,
          pagination: paged.pagination,
        };
      }),
  );

  // 5. discogs_collection_read
  server.registerTool(
    "discogs_collection_read",
    {
      title: "Read Discogs Collection",
      description:
        "Inspect collection folders, custom fields/dropdown options, owned instances of a specific Release ID (contains), collection items (with optional local text query filter), or estimated collection value. Omit username to target the authenticated owner.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        action: z
          .enum([
            "folders",
            "folder_get",
            "fields",
            "list",
            "contains",
            "value",
          ])
          .describe("Read operation to perform."),
        username: z
          .string()
          .optional()
          .describe("Discogs username (defaults to authenticated owner)."),
        folderId: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Folder ID (0 = All aggregate view, 1 = Uncategorized, >=2 = custom folder). Defaults to 0 for list.",
          ),
        releaseId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Release ID (required for action='contains')."),
        query: z
          .string()
          .optional()
          .describe(
            "Case-insensitive local text filter across title, artists, labels, catalog numbers, formats, and notes (for action='list').",
          ),
        sort: z
          .enum([
            "label",
            "artist",
            "title",
            "catno",
            "format",
            "rating",
            "added",
            "year",
          ])
          .optional()
          .describe("Sort field for action='list'."),
        sortOrder: sortOrderEnum.optional(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
        all: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const username = await runtime.resolveUsername(args.username);
        switch (args.action) {
          case "folders":
            return {
              username,
              folders: await runtime.collection.folders(username),
            };
          case "folder_get": {
            const folderId = args.folderId;
            if (folderId === undefined) {
              throw new AppError({
                kind: "usage",
                code: "GROOVECTL_MISSING_ARGUMENT",
                message: "folderId is required for action='folder_get'.",
              });
            }
            return {
              username,
              folder: await runtime.collection.getFolder(username, folderId),
            };
          }
          case "fields":
            return {
              username,
              fields: await runtime.collection.fields(username),
            };
          case "contains": {
            const releaseId = requirePositiveInt(args.releaseId, "releaseId");
            const instances = await runtime.collection.contains(
              username,
              releaseId,
            );
            return {
              username,
              releaseId,
              owned: instances.length > 0,
              count: instances.length,
              instances,
            };
          }
          case "value": {
            const value = await runtime.collection.value(username);
            return {
              username,
              value,
              note: "Estimated Discogs collection value based on sales history, not guaranteed sale proceeds.",
            };
          }
          case "list": {
            assertNotConflictingPagination(args.all, args.page);
            const folderId = args.folderId ?? 0;
            const perPage = args.perPage ?? 50;
            const listParams = {
              ...(args.sort === undefined ? {} : { sort: args.sort }),
              ...(args.sortOrder === undefined
                ? {}
                : { sort_order: args.sortOrder }),
              per_page: perPage,
            };
            const predicate =
              args.query === undefined
                ? undefined
                : (item: Parameters<typeof matchesCollectionQuery>[0]) =>
                    matchesCollectionQuery(item, args.query ?? "");

            if (args.all === true) {
              const scan = await collectBounded(
                runtime.collection.listAll(username, folderId, listParams),
                {
                  ...(args.limit === undefined ? {} : { limit: args.limit }),
                  perPage,
                },
                predicate,
              );
              return {
                username,
                folderId,
                items: scan.items,
                pagination: {
                  mode: "all",
                  perPage,
                  returned: scan.items.length,
                  scanned: scan.scanned,
                  hasMore: scan.hasMore,
                  truncated: scan.truncated,
                },
              };
            }

            const page = args.page ?? 1;
            const rawItems = await runtime.collection.list(username, folderId, {
              ...listParams,
              page,
            });
            const items =
              predicate === undefined ? rawItems : rawItems.filter(predicate);
            const paged = sliceSinglePage(
              items,
              page,
              perPage,
              args.limit,
              rawItems.length,
            );
            return {
              username,
              folderId,
              items: paged.items,
              pagination: paged.pagination,
            };
          }
        }
      }),
  );

  // 6. discogs_wantlist_read
  server.registerTool(
    "discogs_wantlist_read",
    {
      title: "Read Discogs Wantlist",
      description:
        "List wantlist items for the authenticated owner (or a public username), with optional local text query filtering and bounded multi-page scanning.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        username: z
          .string()
          .optional()
          .describe("Discogs username (defaults to authenticated owner)."),
        query: z
          .string()
          .optional()
          .describe(
            "Case-insensitive local text filter across title, artists, labels, catalog numbers, formats, and notes.",
          ),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
        all: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        assertNotConflictingPagination(args.all, args.page);
        const username = await runtime.resolveUsername(args.username);
        const perPage = args.perPage ?? 50;
        const predicate =
          args.query === undefined
            ? undefined
            : (item: Parameters<typeof matchesWantlistQuery>[0]) =>
                matchesWantlistQuery(item, args.query ?? "");

        if (args.all === true) {
          const scan = await collectBounded(
            runtime.wantlist.listAll(username, { per_page: perPage }),
            {
              ...(args.limit === undefined ? {} : { limit: args.limit }),
              perPage,
            },
            predicate,
          );
          return {
            username,
            items: scan.items,
            pagination: {
              mode: "all",
              perPage,
              returned: scan.items.length,
              scanned: scan.scanned,
              hasMore: scan.hasMore,
              truncated: scan.truncated,
            },
          };
        }

        const page = args.page ?? 1;
        const rawItems = await runtime.wantlist.list(username, {
          page,
          per_page: perPage,
        });
        const items =
          predicate === undefined ? rawItems : rawItems.filter(predicate);
        const paged = sliceSinglePage(
          items,
          page,
          perPage,
          args.limit,
          rawItems.length,
        );
        return {
          username,
          items: paged.items,
          pagination: paged.pagination,
        };
      }),
  );

  // 7. discogs_user_and_lists
  server.registerTool(
    "discogs_user_and_lists",
    {
      title: "Read Discogs User Profile and Curated Lists",
      description:
        "Inspect a Discogs user profile, list a user's curated lists, or retrieve items in a specific list by List ID.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        action: z
          .enum(["profile", "lists", "list_get"])
          .describe("Operation to perform."),
        username: z
          .string()
          .optional()
          .describe("Discogs username (defaults to authenticated owner)."),
        listId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Numeric List ID (required for action='list_get')."),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
        all: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        switch (args.action) {
          case "profile": {
            const username = await runtime.resolveUsername(args.username);
            return { profile: await runtime.users.getProfile(username) };
          }
          case "lists": {
            assertNotConflictingPagination(args.all, args.page);
            const username = await runtime.resolveUsername(args.username);
            const perPage = args.perPage ?? 50;
            if (args.all === true) {
              const scan = await collectBounded(
                runtime.users.getListsAll(username, { per_page: perPage }),
                {
                  ...(args.limit === undefined ? {} : { limit: args.limit }),
                  perPage,
                },
              );
              return {
                username,
                lists: scan.items,
                pagination: {
                  mode: "all",
                  perPage,
                  returned: scan.items.length,
                  scanned: scan.scanned,
                  hasMore: scan.hasMore,
                  truncated: scan.truncated,
                },
              };
            }
            const page = args.page ?? 1;
            const lists = await runtime.users.getLists(username, {
              page,
              per_page: perPage,
            });
            const paged = sliceSinglePage(lists, page, perPage, args.limit);
            return {
              username,
              lists: paged.items,
              pagination: paged.pagination,
            };
          }
          case "list_get": {
            const listId = requirePositiveInt(args.listId, "listId");
            return { list: await runtime.users.getList(listId) };
          }
        }
      }),
  );

  // 8. discogs_marketplace_pricing
  server.registerTool(
    "discogs_marketplace_pricing",
    {
      title: "Get Official Discogs Marketplace Pricing & Fees",
      description:
        "Official Discogs Marketplace API reads: current lowest price and listing count ('stats'), condition-graded price suggestions ('price_suggestions', requires seller settings on Discogs), or selling fee estimate ('fee'). Prices exclude shipping and taxes.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        action: z
          .enum(["stats", "price_suggestions", "fee"])
          .describe("Pricing query to execute."),
        releaseId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Release ID (required for action='stats' and action='price_suggestions').",
          ),
        currency: currencyEnum
          .optional()
          .describe(
            "Discogs currency code (USD, GBP, EUR, CAD, AUD, JPY, CHF, MXN, BRL, NZD, SEK, ZAR).",
          ),
        price: z
          .number()
          .nonnegative()
          .optional()
          .describe("Sale price amount (required for action='fee')."),
      },
    },
    async (args) =>
      runTool(
        async () => {
          switch (args.action) {
            case "stats": {
              const releaseId = requirePositiveInt(args.releaseId, "releaseId");
              const stats = await runtime.marketplace.getStats(
                releaseId,
                args.currency,
              );
              return {
                stats,
                note: "Current Marketplace snapshot from the official Discogs API. Prices exclude shipping and taxes; null means unknown or unavailable, never zero.",
              };
            }
            case "price_suggestions": {
              const releaseId = requirePositiveInt(args.releaseId, "releaseId");
              const suggestions =
                await runtime.marketplace.getPriceSuggestions(releaseId);
              return {
                releaseId,
                suggestions,
                note:
                  suggestions.length === 0
                    ? "Discogs has no recorded Marketplace sales history for this release."
                    : "Official Discogs condition-graded suggested prices (Mint down to Poor), excluding shipping and taxes.",
              };
            }
            case "fee": {
              if (
                args.price === undefined ||
                !Number.isFinite(args.price) ||
                args.price <= 0
              ) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_MISSING_ARGUMENT",
                  message: "price must be a positive number for action='fee'.",
                });
              }
              const fee = await runtime.marketplace.getFee(
                args.price.toFixed(2),
                args.currency,
              );
              return {
                ...fee,
                note: "Official Discogs selling fee quote only; excludes payment processor and shipping fees.",
              };
            }
          }
        },
        { operation: args.action },
      ),
  );

  // 9. discogs_marketplace_browse
  server.registerTool(
    "discogs_marketplace_browse",
    {
      title: "Browse Discogs Marketplace Offers, Inventory & Listings",
      description:
        "Browse release offers ('offers', best-effort website reader — NOT API-verified), list a seller's inventory ('inventory', official API), or inspect/verify a single listing by Listing ID ('listing_get', official API).",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        action: z
          .enum(["offers", "inventory", "listing_get"])
          .describe("Browse action to run."),
        releaseId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Release ID (required for action='offers')."),
        listingId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Listing ID (required for action='listing_get')."),
        username: z
          .string()
          .optional()
          .describe(
            "Seller username for action='inventory' (defaults to authenticated owner).",
          ),
        currency: currencyEnum
          .optional()
          .describe(
            "Currency filter for action='offers' (required with maxPrice) or display currency for action='listing_get'.",
          ),
        shipsFrom: z
          .string()
          .optional()
          .describe(
            "Seller shipping country for action='offers' (e.g. 'United Kingdom', 'United States', 'Germany', 'Japan').",
          ),
        minMedia: mediaGradeEnum
          .optional()
          .describe(
            "Minimum media grade for action='offers' (e.g. VG+, NM, M).",
          ),
        minSleeve: mediaGradeEnum
          .optional()
          .describe("Minimum sleeve grade for action='offers'."),
        maxPrice: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            "Maximum item price for action='offers' (requires currency).",
          ),
        minSellerRating: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe(
            "Minimum seller rating percentage (0–100) for action='offers'.",
          ),
        includeUnavailable: z
          .boolean()
          .optional()
          .describe(
            "Include offers marked unavailable in the reader's region (default false).",
          ),
        offerSort: offerSortEnum
          .optional()
          .describe("Sort order for action='offers' (default 'price-asc')."),
        inventoryStatus: listingStatusEnum
          .optional()
          .describe("Status filter for action='inventory'."),
        inventorySort: inventorySortEnum
          .optional()
          .describe("Sort field for action='inventory'."),
        sortOrder: sortOrderEnum
          .optional()
          .describe("Sort direction for action='inventory'."),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
        all: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        switch (args.action) {
          case "offers": {
            const releaseId = requirePositiveInt(args.releaseId, "releaseId");
            assertOptionalPositiveNumber(args.maxPrice, "maxPrice");
            return await runtime.offers.list(releaseId, {
              ...(args.page === undefined ? {} : { page: args.page }),
              ...(args.perPage === undefined ? {} : { perPage: args.perPage }),
              ...(args.all === undefined ? {} : { all: args.all }),
              ...(args.limit === undefined ? {} : { limit: args.limit }),
              ...(args.offerSort === undefined ? {} : { sort: args.offerSort }),
              ...(args.shipsFrom === undefined
                ? {}
                : { shipsFrom: args.shipsFrom }),
              ...(args.currency === undefined
                ? {}
                : { currency: args.currency }),
              ...(args.minMedia === undefined
                ? {}
                : { minMedia: args.minMedia }),
              ...(args.minSleeve === undefined
                ? {}
                : { minSleeve: args.minSleeve }),
              ...(args.maxPrice === undefined
                ? {}
                : { maxPrice: args.maxPrice }),
              ...(args.minSellerRating === undefined
                ? {}
                : { minSellerRating: args.minSellerRating }),
              ...(args.includeUnavailable === undefined
                ? {}
                : { includeUnavailable: args.includeUnavailable }),
            });
          }
          case "listing_get": {
            const listingId = requirePositiveInt(args.listingId, "listingId");
            return {
              listing: await runtime.marketplace.getListing(
                listingId,
                args.currency,
              ),
              meta: { source: "official_api", apiVerified: true },
            };
          }
          case "inventory": {
            assertNotConflictingPagination(args.all, args.page);
            const username = await runtime.resolveUsername(args.username);
            const perPage = args.perPage ?? 50;
            const invParams = {
              ...(args.inventoryStatus === undefined
                ? {}
                : { status: args.inventoryStatus }),
              ...(args.inventorySort === undefined
                ? {}
                : { sort: args.inventorySort }),
              ...(args.sortOrder === undefined
                ? {}
                : { sort_order: args.sortOrder }),
              per_page: perPage,
            };
            if (args.all === true) {
              const scan = await collectBounded(
                runtime.marketplace.getInventoryAll(username, invParams),
                {
                  ...(args.limit === undefined ? {} : { limit: args.limit }),
                  perPage,
                },
              );
              return {
                username,
                items: scan.items,
                pagination: {
                  mode: "all",
                  perPage,
                  returned: scan.items.length,
                  scanned: scan.scanned,
                  hasMore: scan.hasMore,
                  truncated: scan.truncated,
                },
              };
            }
            const page = args.page ?? 1;
            const items = await runtime.marketplace.getInventory(username, {
              ...invParams,
              page,
            });
            const paged = sliceSinglePage(items, page, perPage, args.limit);
            return {
              username,
              items: paged.items,
              pagination: paged.pagination,
            };
          }
        }
      }),
  );

  // 10. discogs_marketplace_orders_read
  server.registerTool(
    "discogs_marketplace_orders_read",
    {
      title: "Read Discogs Seller Orders & Messages",
      description:
        "Inspect the authenticated seller's Discogs Marketplace orders ('list', 'get') and order messages ('messages').",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        action: z
          .enum(["list", "get", "messages"])
          .describe("Read operation for orders."),
        orderId: z
          .string()
          .optional()
          .describe(
            "Order ID such as '12345-1' (required for 'get' and 'messages').",
          ),
        status: z
          .string()
          .optional()
          .describe("Optional order status filter for action='list'."),
        createdAfter: z
          .string()
          .optional()
          .describe("ISO-8601 timestamp lower bound for action='list'."),
        createdBefore: z
          .string()
          .optional()
          .describe("ISO-8601 timestamp upper bound for action='list'."),
        archived: z
          .boolean()
          .optional()
          .describe("Filter archived orders for action='list'."),
        sort: orderSortEnum.optional(),
        sortOrder: sortOrderEnum.optional(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
        all: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        switch (args.action) {
          case "list": {
            assertNotConflictingPagination(args.all, args.page);
            const perPage = args.perPage ?? 50;
            const orderParams = {
              ...(args.status === undefined ? {} : { status: args.status }),
              ...(args.createdAfter === undefined
                ? {}
                : { created_after: args.createdAfter }),
              ...(args.createdBefore === undefined
                ? {}
                : { created_before: args.createdBefore }),
              ...(args.archived === undefined
                ? {}
                : { archived: args.archived }),
              ...(args.sort === undefined ? {} : { sort: args.sort }),
              ...(args.sortOrder === undefined
                ? {}
                : { sort_order: args.sortOrder }),
              per_page: perPage,
            };
            if (args.all === true) {
              const scan = await collectBounded(
                runtime.marketplace.getOrdersAll(orderParams),
                {
                  ...(args.limit === undefined ? {} : { limit: args.limit }),
                  perPage,
                },
              );
              return {
                orders: scan.items,
                pagination: {
                  mode: "all",
                  perPage,
                  returned: scan.items.length,
                  scanned: scan.scanned,
                  hasMore: scan.hasMore,
                  truncated: scan.truncated,
                },
              };
            }
            const page = args.page ?? 1;
            const orders = await runtime.marketplace.getOrders({
              ...orderParams,
              page,
            });
            const paged = sliceSinglePage(orders, page, perPage, args.limit);
            return {
              orders: paged.items,
              pagination: paged.pagination,
            };
          }
          case "get": {
            const orderId = requireNonEmptyString(args.orderId, "orderId");
            return { order: await runtime.marketplace.getOrder(orderId) };
          }
          case "messages": {
            assertNotConflictingPagination(args.all, args.page);
            const orderId = requireNonEmptyString(args.orderId, "orderId");
            const perPage = args.perPage ?? 50;
            if (args.all === true) {
              const scan = await collectBounded(
                runtime.marketplace.getOrderMessagesAll(orderId, {
                  per_page: perPage,
                }),
                {
                  ...(args.limit === undefined ? {} : { limit: args.limit }),
                  perPage,
                },
              );
              return {
                orderId,
                messages: scan.items,
                pagination: {
                  mode: "all",
                  perPage,
                  returned: scan.items.length,
                  scanned: scan.scanned,
                  hasMore: scan.hasMore,
                  truncated: scan.truncated,
                },
              };
            }
            const page = args.page ?? 1;
            const messages = await runtime.marketplace.getOrderMessages(
              orderId,
              { page, per_page: perPage },
            );
            const paged = sliceSinglePage(messages, page, perPage, args.limit);
            return {
              orderId,
              messages: paged.items,
              pagination: paged.pagination,
            };
          }
        }
      }),
  );

  // 11. discogs_release_rating_write
  server.registerTool(
    "discogs_release_rating_write",
    {
      title: "Set or Remove Discogs Release Rating",
      description:
        "Set (1–5) or remove the authenticated owner's rating on a specific Discogs Release ID. Supports dryRun=true.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        action: z.enum(["set", "remove"]).describe("Rating mutation action."),
        releaseId: z.number().int().min(1).describe("Numeric Release ID."),
        rating: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Star rating 1–5 (required for action='set')."),
        dryRun: z
          .boolean()
          .optional()
          .describe("Preview without mutating Discogs (default false)."),
      },
    },
    async (args) =>
      runTool(
        async () => {
          const username = await runtime.resolveUsername();
          const dryRun = args.dryRun ?? false;
          if (args.action === "set") {
            if (args.rating === undefined) {
              throw new AppError({
                kind: "usage",
                code: "GROOVECTL_MISSING_ARGUMENT",
                message: "rating (1–5) is required for action='set'.",
              });
            }
            if (dryRun) {
              return {
                action: "release.rating.set",
                username,
                releaseId: args.releaseId,
                rating: args.rating,
                dryRun: true,
              };
            }
            const result = await runtime.database.setReleaseRating(
              args.releaseId,
              username,
              args.rating,
            );
            return { action: "release.rating.set", ...result, dryRun: false };
          }
          if (dryRun) {
            return {
              action: "release.rating.remove",
              username,
              releaseId: args.releaseId,
              dryRun: true,
            };
          }
          await runtime.database.deleteReleaseRating(args.releaseId, username);
          return {
            action: "release.rating.remove",
            username,
            releaseId: args.releaseId,
            dryRun: false,
          };
        },
        { requireWrite: true },
      ),
  );

  // 12. discogs_collection_write
  server.registerTool(
    "discogs_collection_write",
    {
      title: "Mutate Discogs Collection",
      description:
        "Add/update/remove collection copies, create/rename/delete custom folders (ID >= 2), or set custom field notes on a collection instance. Always check contains/folders/fields first. Supports dryRun=true.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        action: z
          .enum([
            "add",
            "update",
            "remove",
            "folder_create",
            "folder_rename",
            "folder_delete",
            "note_set",
          ])
          .describe("Collection mutation to perform."),
        folderId: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Current folder ID (defaults to 1 Uncategorized for 'add'; required for 'update', 'remove', 'folder_rename', 'folder_delete', 'note_set').",
          ),
        targetFolderId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Destination folder ID when moving an item via 'update'."),
        releaseId: z.number().int().min(1).optional(),
        instanceId: z.number().int().min(1).optional(),
        rating: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe(
            "Collection instance rating (0 clears rating, 1–5 sets it).",
          ),
        name: z
          .string()
          .optional()
          .describe("Folder name for 'folder_create' or 'folder_rename'."),
        fieldId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Real custom field ID from discogs_collection_read(action='fields') for 'note_set'.",
          ),
        value: z
          .string()
          .optional()
          .describe("Field value for 'note_set' (pass '' to clear)."),
        dryRun: z
          .boolean()
          .optional()
          .describe("Preview without mutating Discogs (default false)."),
      },
    },
    async (args) =>
      runTool(
        async () => {
          const username = await runtime.resolveUsername();
          const dryRun = args.dryRun ?? false;

          switch (args.action) {
            case "add": {
              const releaseId = requirePositiveInt(args.releaseId, "releaseId");
              const folderId = args.folderId ?? 1;
              if (folderId === 0) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_PROTECTED_FOLDER",
                  message:
                    "Cannot add releases directly to aggregate folder 0; use folder 1 (Uncategorized) or a custom folder ID >= 2.",
                });
              }
              if (dryRun) {
                return {
                  action: "collection.add",
                  username,
                  folderId,
                  releaseId,
                  dryRun: true,
                };
              }
              const added = await runtime.collection.add(
                username,
                folderId,
                releaseId,
              );
              return {
                action: "collection.add",
                username,
                ...added,
                dryRun: false,
              };
            }
            case "update": {
              const folderId = requirePositiveInt(args.folderId, "folderId");
              const releaseId = requirePositiveInt(args.releaseId, "releaseId");
              const instanceId = requirePositiveInt(
                args.instanceId,
                "instanceId",
              );
              if (
                args.targetFolderId === undefined &&
                args.rating === undefined
              ) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_NO_UPDATE_FIELDS",
                  message:
                    "Provide targetFolderId and/or rating for action='update'.",
                });
              }
              const updatePayload = {
                ...(args.targetFolderId === undefined
                  ? {}
                  : { folder_id: args.targetFolderId }),
                ...(args.rating === undefined ? {} : { rating: args.rating }),
              };
              if (dryRun) {
                return {
                  action: "collection.update",
                  username,
                  folderId,
                  releaseId,
                  instanceId,
                  update: updatePayload,
                  dryRun: true,
                };
              }
              await runtime.collection.update(
                username,
                folderId,
                releaseId,
                instanceId,
                updatePayload,
              );
              return {
                action: "collection.update",
                username,
                folderId: args.targetFolderId ?? folderId,
                releaseId,
                instanceId,
                ...(args.rating === undefined ? {} : { rating: args.rating }),
                dryRun: false,
              };
            }
            case "remove": {
              const folderId = requirePositiveInt(args.folderId, "folderId");
              const releaseId = requirePositiveInt(args.releaseId, "releaseId");
              const instanceId = requirePositiveInt(
                args.instanceId,
                "instanceId",
              );
              if (dryRun) {
                return {
                  action: "collection.remove",
                  username,
                  folderId,
                  releaseId,
                  instanceId,
                  dryRun: true,
                };
              }
              await runtime.collection.remove(
                username,
                folderId,
                releaseId,
                instanceId,
              );
              return {
                action: "collection.remove",
                username,
                folderId,
                releaseId,
                instanceId,
                dryRun: false,
              };
            }
            case "folder_create": {
              const name = requireNonEmptyString(args.name, "name");
              if (dryRun) {
                return {
                  action: "collection.folder.create",
                  username,
                  folderName: name,
                  dryRun: true,
                };
              }
              const folder = await runtime.collection.createFolder(
                username,
                name,
              );
              return {
                action: "collection.folder.create",
                username,
                folder,
                dryRun: false,
              };
            }
            case "folder_rename": {
              const folderId = args.folderId;
              if (folderId === undefined || folderId < 2) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_PROTECTED_FOLDER",
                  message:
                    "Only custom folders (folderId >= 2) can be renamed; folders 0 and 1 are built-in.",
                });
              }
              const name = requireNonEmptyString(args.name, "name");
              if (dryRun) {
                return {
                  action: "collection.folder.rename",
                  username,
                  folderId,
                  folderName: name,
                  dryRun: true,
                };
              }
              const folder = await runtime.collection.renameFolder(
                username,
                folderId,
                name,
              );
              return {
                action: "collection.folder.rename",
                username,
                folder,
                dryRun: false,
              };
            }
            case "folder_delete": {
              const folderId = args.folderId;
              if (folderId === undefined || folderId < 2) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_PROTECTED_FOLDER",
                  message:
                    "Only empty custom folders (folderId >= 2) can be deleted; folders 0 and 1 are built-in.",
                });
              }
              if (dryRun) {
                return {
                  action: "collection.folder.delete",
                  username,
                  folderId,
                  dryRun: true,
                };
              }
              await runtime.collection.deleteFolder(username, folderId);
              return {
                action: "collection.folder.delete",
                username,
                folderId,
                dryRun: false,
              };
            }
            case "note_set": {
              const folderId = requirePositiveInt(args.folderId, "folderId");
              const releaseId = requirePositiveInt(args.releaseId, "releaseId");
              const instanceId = requirePositiveInt(
                args.instanceId,
                "instanceId",
              );
              const fieldId = requirePositiveInt(args.fieldId, "fieldId");
              if (args.value === undefined) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_MISSING_ARGUMENT",
                  message:
                    "value is required for action='note_set' (pass '' to clear).",
                });
              }
              if (dryRun) {
                return {
                  action: "collection.note.set",
                  username,
                  folderId,
                  releaseId,
                  instanceId,
                  fieldId,
                  value: args.value,
                  dryRun: true,
                };
              }
              await runtime.collection.setField(
                username,
                folderId,
                releaseId,
                instanceId,
                fieldId,
                args.value,
              );
              return {
                action: "collection.note.set",
                username,
                folderId,
                releaseId,
                instanceId,
                fieldId,
                value: args.value,
                dryRun: false,
              };
            }
          }
        },
        { requireWrite: true },
      ),
  );

  // 13. discogs_wantlist_write
  server.registerTool(
    "discogs_wantlist_write",
    {
      title: "Mutate Discogs Wantlist",
      description:
        "Add, update (notes/rating), or remove a Release ID in the authenticated owner's wantlist. Supports dryRun=true.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        action: z
          .enum(["add", "update", "remove"])
          .describe("Wantlist action."),
        releaseId: z.number().int().min(1).describe("Numeric Release ID."),
        rating: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe("Optional rating (0–5)."),
        notes: z.string().optional().describe("Optional wantlist notes."),
        dryRun: z
          .boolean()
          .optional()
          .describe("Preview without mutating Discogs (default false)."),
      },
    },
    async (args) =>
      runTool(
        async () => {
          const username = await runtime.resolveUsername();
          const dryRun = args.dryRun ?? false;
          const update = {
            ...(args.rating === undefined ? {} : { rating: args.rating }),
            ...(args.notes === undefined ? {} : { notes: args.notes }),
          };

          switch (args.action) {
            case "add": {
              if (dryRun) {
                return {
                  action: "wantlist.add",
                  username,
                  releaseId: args.releaseId,
                  ...update,
                  dryRun: true,
                };
              }
              const item = await runtime.wantlist.add(
                username,
                args.releaseId,
                update,
              );
              return { action: "wantlist.add", username, item, dryRun: false };
            }
            case "update": {
              if (args.rating === undefined && args.notes === undefined) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_NO_UPDATE_FIELDS",
                  message: "Provide notes and/or rating for action='update'.",
                });
              }
              if (dryRun) {
                return {
                  action: "wantlist.update",
                  username,
                  releaseId: args.releaseId,
                  ...update,
                  dryRun: true,
                };
              }
              const item = await runtime.wantlist.update(
                username,
                args.releaseId,
                update,
              );
              return {
                action: "wantlist.update",
                username,
                item,
                dryRun: false,
              };
            }
            case "remove": {
              if (dryRun) {
                return {
                  action: "wantlist.remove",
                  username,
                  releaseId: args.releaseId,
                  dryRun: true,
                };
              }
              await runtime.wantlist.remove(username, args.releaseId);
              return {
                action: "wantlist.remove",
                username,
                releaseId: args.releaseId,
                dryRun: false,
              };
            }
          }
        },
        { requireWrite: true },
      ),
  );

  // 14. discogs_marketplace_listing_write
  server.registerTool(
    "discogs_marketplace_listing_write",
    {
      title: "Create, Update, or Delete Seller Marketplace Listing",
      description:
        "Manage the authenticated seller's own Marketplace listings. 'create' defaults to status='Draft' for safety. 'update' reads and merges existing listing fields (and refuses Sold/Expired listings unless status is explicitly passed). Condition accepts shorthands (M, NM, M-, VG+, VG, G+, G, F, P) or full Discogs labels. Supports dryRun=true.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        action: z
          .enum(["create", "update", "delete"])
          .describe("Listing write operation."),
        releaseId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Release ID (required for action='create')."),
        listingId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Listing ID (required for 'update' and 'delete')."),
        condition: z
          .string()
          .optional()
          .describe(
            "Media condition shorthand (M, NM, M-, VG+, VG, G+, G, F, P) or full Discogs grade.",
          ),
        sleeveCondition: z
          .string()
          .optional()
          .describe(
            "Sleeve condition shorthand, full grade, or Generic / Not Graded / No Cover.",
          ),
        price: z
          .number()
          .nonnegative()
          .optional()
          .describe("Listing price in your Discogs seller currency."),
        status: z
          .enum(["Draft", "For Sale"])
          .optional()
          .describe("Listing status (defaults to 'Draft' on create)."),
        comments: z.string().optional(),
        allowOffers: z.boolean().optional(),
        externalId: z.string().optional(),
        location: z.string().optional(),
        weight: z.number().nonnegative().optional(),
        formatQuantity: z.number().int().min(1).optional(),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            "Preview merged payload without mutating Discogs (default false).",
          ),
      },
    },
    async (args) =>
      runTool(
        async () => {
          const dryRun = args.dryRun ?? false;

          const normalizedCondition =
            args.condition === undefined
              ? undefined
              : normalizeMediaCondition(args.condition);
          if (
            args.condition !== undefined &&
            normalizedCondition === undefined
          ) {
            throw new AppError({
              kind: "usage",
              code: "GROOVECTL_INVALID_CONDITION",
              message: `Invalid media condition "${args.condition}".`,
              remediation:
                "Use M, NM, M-, VG+, VG, G+, G, F, P or the full Discogs condition label.",
            });
          }

          const normalizedSleeve =
            args.sleeveCondition === undefined
              ? undefined
              : normalizeSleeveCondition(args.sleeveCondition);
          if (
            args.sleeveCondition !== undefined &&
            normalizedSleeve === undefined
          ) {
            throw new AppError({
              kind: "usage",
              code: "GROOVECTL_INVALID_CONDITION",
              message: `Invalid sleeve condition "${args.sleeveCondition}".`,
              remediation:
                "Use a media grade shorthand/label or Generic, Not Graded, or No Cover.",
            });
          }

          switch (args.action) {
            case "create": {
              const releaseId = requirePositiveInt(args.releaseId, "releaseId");
              if (normalizedCondition === undefined) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_MISSING_ARGUMENT",
                  message: "condition is required for action='create'.",
                });
              }
              if (
                args.price === undefined ||
                !Number.isFinite(args.price) ||
                args.price <= 0
              ) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_MISSING_ARGUMENT",
                  message:
                    "price must be a positive number for action='create'.",
                });
              }
              const payload: MarketplaceListingWritePayload = {
                release_id: releaseId,
                condition: normalizedCondition,
                price: args.price,
                status: args.status ?? "Draft",
                ...(normalizedSleeve === undefined
                  ? {}
                  : { sleeve_condition: normalizedSleeve }),
                ...(args.comments === undefined
                  ? {}
                  : { comments: args.comments }),
                ...(args.allowOffers === undefined
                  ? {}
                  : { allow_offers: args.allowOffers }),
                ...(args.externalId === undefined
                  ? {}
                  : { external_id: args.externalId }),
                ...(args.location === undefined
                  ? {}
                  : { location: args.location }),
                ...(args.weight === undefined ? {} : { weight: args.weight }),
                ...(args.formatQuantity === undefined
                  ? {}
                  : { format_quantity: args.formatQuantity }),
              };
              if (dryRun) {
                return {
                  action: "marketplace.listing.create",
                  payload,
                  dryRun: true,
                };
              }
              return await runtime.marketplace.createListing(payload);
            }
            case "update": {
              const listingId = requirePositiveInt(args.listingId, "listingId");
              assertOptionalPositiveNumber(args.price, "price");
              const patch = {
                ...(normalizedCondition === undefined
                  ? {}
                  : { condition: normalizedCondition }),
                ...(normalizedSleeve === undefined
                  ? {}
                  : { sleeveCondition: normalizedSleeve }),
                ...(args.price === undefined ? {} : { price: args.price }),
                ...(args.status === undefined ? {} : { status: args.status }),
                ...(args.comments === undefined
                  ? {}
                  : { comments: args.comments }),
                ...(args.allowOffers === undefined
                  ? {}
                  : { allowOffers: args.allowOffers }),
                ...(args.externalId === undefined
                  ? {}
                  : { externalId: args.externalId }),
                ...(args.location === undefined
                  ? {}
                  : { location: args.location }),
                ...(args.weight === undefined ? {} : { weight: args.weight }),
                ...(args.formatQuantity === undefined
                  ? {}
                  : { formatQuantity: args.formatQuantity }),
              };
              if (Object.keys(patch).length === 0) {
                throw new AppError({
                  kind: "usage",
                  code: "GROOVECTL_NO_UPDATE_FIELDS",
                  message:
                    "Provide at least one listing field to update (e.g. price, status, condition, sleeveCondition, comments, allowOffers, location, weight, formatQuantity, externalId).",
                });
              }
              const payload = await runtime.marketplace.prepareListingUpdate(
                listingId,
                patch,
              );
              if (dryRun) {
                return {
                  action: "marketplace.listing.update",
                  listingId,
                  mergedPayload: payload,
                  dryRun: true,
                };
              }
              await runtime.marketplace.updateListing(listingId, payload);
              return {
                action: "marketplace.listing.update",
                listingId,
                releaseId: payload.release_id,
                status: payload.status,
                condition: payload.condition,
                sleeveCondition: payload.sleeve_condition ?? null,
                price: payload.price,
                marketplaceUrl: `https://www.discogs.com/sell/item/${String(listingId)}`,
                dryRun: false,
              };
            }
            case "delete": {
              const listingId = requirePositiveInt(args.listingId, "listingId");
              if (dryRun) {
                return {
                  action: "marketplace.listing.delete",
                  listingId,
                  dryRun: true,
                };
              }
              await runtime.marketplace.deleteListing(listingId);
              return {
                action: "marketplace.listing.delete",
                listingId,
                dryRun: false,
              };
            }
          }
        },
        { requireWrite: true },
      ),
  );

  // 15. discogs_marketplace_orders_write
  server.registerTool(
    "discogs_marketplace_orders_write",
    {
      title: "Update Discogs Seller Order or Post Message",
      description:
        "Update an authenticated seller order's status/shipping amount ('update') or post a buyer-visible order message ('message'). Confirm concrete targets with the user before sending. Supports dryRun=true.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        action: z
          .enum(["update", "message"])
          .describe("Order write operation."),
        orderId: z.string().min(1).describe("Order ID (e.g. '12345-1')."),
        status: z
          .string()
          .optional()
          .describe(
            "New Discogs order status (e.g. 'Shipped', 'Invoice Sent').",
          ),
        shipping: z
          .number()
          .nonnegative()
          .optional()
          .describe("Updated shipping amount (for action='update')."),
        message: z
          .string()
          .optional()
          .describe(
            "Message text to send on the order (for action='message').",
          ),
        dryRun: z
          .boolean()
          .optional()
          .describe("Preview without mutating Discogs (default false)."),
      },
    },
    async (args) =>
      runTool(
        async () => {
          const orderId = requireNonEmptyString(args.orderId, "orderId");
          const status = optionalTrimmedString(args.status, "status");
          const message = optionalTrimmedString(args.message, "message");
          const dryRun = args.dryRun ?? false;

          if (args.action === "update") {
            if (status === undefined && args.shipping === undefined) {
              throw new AppError({
                kind: "usage",
                code: "GROOVECTL_NO_UPDATE_FIELDS",
                message: "Provide status and/or shipping for action='update'.",
              });
            }
            const payload = {
              ...(status === undefined ? {} : { status }),
              ...(args.shipping === undefined
                ? {}
                : { shipping: args.shipping }),
            };
            if (dryRun) {
              return {
                action: "marketplace.order.update",
                orderId,
                payload,
                dryRun: true,
              };
            }
            const order = await runtime.marketplace.updateOrder(
              orderId,
              payload,
            );
            return { action: "marketplace.order.update", order, dryRun: false };
          }

          if (message === undefined && status === undefined) {
            throw new AppError({
              kind: "usage",
              code: "GROOVECTL_NO_UPDATE_FIELDS",
              message: "Provide message and/or status for action='message'.",
            });
          }
          const payload = {
            ...(message === undefined ? {} : { message }),
            ...(status === undefined ? {} : { status }),
          };
          if (dryRun) {
            return {
              action: "marketplace.order.message",
              orderId,
              payload,
              dryRun: true,
            };
          }
          const sent = await runtime.marketplace.addOrderMessage(
            orderId,
            payload,
          );
          return {
            action: "marketplace.order.message",
            orderId,
            message: sent,
            dryRun: false,
          };
        },
        { requireWrite: true },
      ),
  );

  return server;
}
