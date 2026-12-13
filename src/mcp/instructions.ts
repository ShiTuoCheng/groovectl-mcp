import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * Distilled server-level instructions embedded in the MCP `initialize`
 * response so Gemini, Claude, ChatGPT, and local MCP clients follow Discogs
 * domain guardrails even without a separate local skill file.
 */
export const GROOVECTL_MCP_INSTRUCTIONS = `You are connected to groovectl-mcp, a personal Discogs MCP server powered by groovectl/core.

Key Discogs domain rules:
1. Master vs Release vs Listing vs Order:
   - A Master groups editions of an album; a Release ID identifies ONE specific pressing/edition.
   - Collection, wantlist, release ratings, Marketplace stats, price suggestions, and release offers all require a Release ID (never a Master ID).
   - A Listing ID identifies one seller's offer (from /sell/item/<id>), not a Release.
   - An Order ID (e.g. 12345-1) identifies a seller order.
   - When given a Discogs URL, inspect the path (/release/, /master/, /artist/, /label/, /lists/, /sell/item/) before using the ID.
2. Pressing identification:
   - Use discogs_search and discogs_master_get (with official filters: country, mediaFormat, label, released, sort) to narrow candidates, then inspect candidates with discogs_release_get.
   - Cite concrete pressing evidence (matrix/runout identifiers, catalog numbers, labels, companies, format text like 180g/Gatefold, notes) and state any gaps. Never claim an edition is an original/first pressing solely from the earliest displayed year.
3. Pagination honesty:
   - Paginated results include pagination metadata (page, returned, hasMore, truncated). Never represent a single page or truncated scan as a complete inventory.
4. Collection & Wantlist safety:
   - Before adding to the collection, check discogs_collection_read(action="contains") to avoid unintended duplicate copies.
   - Folder 0 is the aggregate read-only view; Folder 1 is Uncategorized; custom folders have ID >= 2. Folders 0 and 1 cannot be renamed or deleted.
   - Before setting custom fields/notes, run discogs_collection_read(action="fields") to obtain real field IDs and allowed dropdown options. Never invent field IDs.
   - Adding a record to the collection does NOT authorize removing it from the wantlist unless asked.
   - Collection value is an estimate, not guaranteed sale proceeds.
5. Marketplace guardrails:
   - Official API pricing (discogs_marketplace_pricing): preserve null as unknown/unavailable (never zero), never convert currencies yourself, state that prices exclude shipping/taxes, and treat stats as a current snapshot.
   - Release offers (discogs_marketplace_browse action="offers") is a BEST-EFFORT WEBSITE READ, NOT an API-verified listing. Always label offers as website reads and note that shippingText is unverified and excluded from item price. Use action="listing_get" for an independent API check on shortlisted listings.
   - If website offers return GROOVECTL_MARKETPLACE_WEB_BLOCKED (HTTP 403/challenge), stop immediately—do not retry in loops or try to bypass challenges. Fall back to official API stats/price_suggestions/listing_get.
   - Seller listing creation defaults to Draft for safety. Updates merge with existing listing fields and refuse Sold/Expired listings unless status is explicitly provided.
   - Strict boundaries: this server NEVER places orders, checks out, modifies carts, converts currencies, stores historical prices, or runs background price-watch polling.
6. Writes & dry-runs:
   - Every write tool supports dryRun=true for previews. Confirm concrete targets before live For Sale listings, order updates/messages, or destructive deletions, and execute mutations serially.`;

export function registerDiscogsPrompts(server: McpServer): void {
  server.registerPrompt(
    "identify_pressing",
    {
      title: "Identify a specific Discogs pressing",
      description:
        "Guide a structured pressing lookup using catalog number, barcode, matrix/runout, master versions, and full release details.",
      argsSchema: {
        query: z
          .string()
          .describe(
            "Album title, artist, catalog number, barcode, matrix/runout text, or Discogs URL.",
          ),
        preferences: z
          .string()
          .optional()
          .describe(
            "Optional constraints such as country, format (Vinyl/LP/CD), year, or AAA/mastering engineer criteria.",
          ),
      },
    },
    ({ query, preferences }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Identify the best matching Discogs pressing(s) for: ${query}`,
              preferences ? `Constraints / preferences: ${preferences}` : "",
              "Workflow:",
              "1. Search with discogs_search (using structured filters like artist, catno, barcode, format, country when available).",
              "2. If a Master exists, call discogs_master_get with includeVersions=true and narrow with server-side filters (country, mediaFormat, label, released) while checking community have/want counts.",
              "3. Inspect shortlisted Release IDs with discogs_release_get and compare concrete pressing evidence: labels/catno, companies, matrix/runout identifiers, format details (e.g., 180g, Gatefold, remastering notes), and release notes.",
              "4. Present a concise comparison with Release IDs, direct Discogs links, concrete evidence, and any caveats (never claim first pressing from year alone).",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "evaluate_market_deal",
    {
      title: "Evaluate Marketplace value and shortlist offers",
      description:
        "Compare official Discogs pricing stats/suggestions against current best-effort release offers and verify shortlisted listings via the API.",
      argsSchema: {
        releaseId: z
          .string()
          .describe("Numeric Discogs Release ID to evaluate."),
        buyerCountry: z
          .string()
          .optional()
          .describe(
            "Preferred seller shipsFrom country (e.g. United Kingdom, United States, Japan, Germany).",
          ),
        currency: z
          .string()
          .optional()
          .describe("Preferred Discogs currency code (e.g. GBP, USD, EUR)."),
        minMedia: z
          .string()
          .optional()
          .describe("Minimum media grade shorthand (e.g. VG+, NM, M)."),
      },
    },
    ({ releaseId, buyerCountry, currency, minMedia }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Evaluate Discogs Marketplace pricing and offers for Release ID ${releaseId}.`,
              buyerCountry
                ? `Preferred seller country (shipsFrom): ${buyerCountry}`
                : "",
              currency ? `Currency: ${currency}` : "",
              minMedia ? `Minimum media condition: ${minMedia}` : "",
              "Workflow:",
              "1. Call discogs_release_get to confirm the exact pressing.",
              "2. Call discogs_marketplace_pricing (action='stats' and action='price_suggestions' if available) for an official price benchmark.",
              "3. Call discogs_marketplace_browse (action='offers') with the requested filters. Label results clearly as best-effort website reads and note shippingText is unverified.",
              "4. If website access is blocked (HTTP 403), stop immediately and report using official API pricing only.",
              "5. For the top 1-3 shortlisted offer IDs, run discogs_marketplace_browse (action='listing_get') for independent API verification and recommend the best value copy with direct listing link(s).",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "audit_collection",
    {
      title: "Inspect or audit Discogs collection",
      description:
        "Check collection folders, custom fields, estimated value, or search across owned records.",
      argsSchema: {
        goal: z
          .string()
          .describe(
            "What to inspect (e.g., find duplicates, summarize folders & estimated value, or search for an artist/label).",
          ),
      },
    },
    ({ goal }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Audit my Discogs collection with goal: ${goal}`,
              "Workflow:",
              "1. Read folders via discogs_collection_read(action='folders') and custom fields via action='fields' if relevant.",
              "2. Use action='value' for estimated value (state clearly that it is an estimate, not guaranteed proceeds).",
              "3. Use action='list' (with all=true and optional query) or action='contains' for a specific Release ID; clearly report if pagination was truncated.",
              "4. Do not mutate the collection unless explicitly requested.",
            ].join("\n"),
          },
        },
      ],
    }),
  );
}
