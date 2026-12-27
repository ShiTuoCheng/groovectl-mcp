import { describe, expect, it, vi } from "vitest";

import { collectBounded } from "../src/discogs/runtime.js";
import { handleMcpRequest } from "../src/mcp/handler.js";
import { GROOVECTL_MCP_INSTRUCTIONS } from "../src/mcp/instructions.js";

const TEST_ENV = {
  DISCOGS_TOKEN: "test_secret_discogs_token_123456",
  MCP_AUTH_PASSPHRASE: "super_secret_owner_passphrase_789",
};

async function postMcp(
  body: unknown,
  fetchMock?: typeof fetch,
  grantedScopes?: readonly string[],
): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = new Request("https://groovectl-mcp.example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const response = await handleMcpRequest(request, TEST_ENV, {
    ...(fetchMock === undefined ? {} : { fetch: fetchMock }),
    ...(grantedScopes === undefined ? {} : { grantedScopes }),
  });
  const json = await response.json<Record<string, unknown>>();
  return { status: response.status, json };
}

function parseToolPayload(rpcResponse: Record<string, unknown>): {
  isError: boolean;
  data: Record<string, unknown>;
} {
  const result = rpcResponse["result"] as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
  const firstText = result.content[0]?.text ?? "{}";
  return {
    isError: result.isError === true,
    data: JSON.parse(firstText) as Record<string, unknown>,
  };
}

describe("groovectl-mcp Streamable HTTP protocol", () => {
  it("rejects GET /mcp with 405 Method Not Allowed (stateless Workers mode)", async () => {
    const response = await handleMcpRequest(
      new Request("https://groovectl-mcp.example.com/mcp", {
        method: "GET",
        headers: { Accept: "text/event-stream" },
      }),
      TEST_ENV,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST, DELETE");
  });

  it("initializes with embedded Discogs instructions and exposes all 15 tools with accurate annotations", async () => {
    const init = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(init.status).toBe(200);
    const initResult = init.json["result"] as {
      serverInfo: { name: string; version: string };
      instructions: string;
    };
    expect(initResult.serverInfo.name).toBe("groovectl-mcp");
    expect(initResult.instructions).toBe(GROOVECTL_MCP_INSTRUCTIONS);

    const toolsResp = await postMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(toolsResp.status).toBe(200);
    const tools = (
      toolsResp.json["result"] as {
        tools: Array<{
          name: string;
          annotations?: {
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
          };
        }>;
      }
    ).tools;

    expect(tools).toHaveLength(15);
    const readTools = tools.filter((t) => t.annotations?.readOnlyHint === true);
    const writeTools = tools.filter(
      (t) => t.annotations?.readOnlyHint === false,
    );
    expect(readTools).toHaveLength(10);
    expect(writeTools).toHaveLength(5);

    const promptsResp = await postMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "prompts/list",
      params: {},
    });
    const prompts = (
      promptsResp.json["result"] as { prompts: Array<{ name: string }> }
    ).prompts;
    expect(prompts.map((p) => p.name).sort()).toEqual([
      "audit_collection",
      "evaluate_market_deal",
      "identify_pressing",
    ]);
  });

  it("fetches full pressing details via groovectl/core DatabaseService", async () => {
    const mockFetch = vi.fn<typeof fetch>((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.pathname).toBe("/releases/1930553");
      expect(url.searchParams.get("curr_abbr")).toBe("GBP");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Discogs token=${TEST_ENV.DISCOGS_TOKEN}`,
      );
      return Promise.resolve(
        Response.json({
          id: 1930553,
          master_id: 69017,
          title: "Mr. Fantasy",
          year: 1971,
          released: "1971",
          country: "UK",
          status: "Accepted",
          data_quality: "Correct",
          notes: "Cut by George Peckham (Porky).",
          lowest_price: 45.5,
          num_for_sale: 12,
          uri: "/release/1930553-Traffic-Mr-Fantasy",
          resource_url: "https://api.discogs.com/releases/1930553",
          artists: [{ name: "Traffic" }],
          formats: [
            {
              name: "Vinyl",
              qty: "1",
              text: "Gatefold",
              descriptions: ["LP", "Album", "Reissue"],
            },
          ],
          labels: [{ name: "Island Records", catno: "ILPS 9061" }],
          companies: [{ name: "Porky", entity_type_name: "Lacquer Cut By" }],
          identifiers: [
            { type: "Matrix / Runout", value: "ILPS 9061 A-2U PORKY" },
          ],
          tracklist: [
            {
              position: "A1",
              title: "Heaven Is In Your Mind",
              duration: "4:16",
            },
          ],
          community: {
            have: 420,
            want: 310,
            rating: { count: 55, average: 4.68 },
          },
          genres: ["Rock"],
          styles: ["Psychedelic Rock"],
        }),
      );
    });

    const resp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "discogs_release_get",
          arguments: { releaseId: 1930553, currency: "GBP" },
        },
      },
      mockFetch,
    );

    const { isError, data } = parseToolPayload(resp.json);
    expect(isError).toBe(false);
    const release = data["release"] as Record<string, unknown>;
    expect(release["masterId"]).toBe(69017);
    expect(release["formats"]).toEqual([
      "Vinyl (LP, Album, Reissue, Gatefold)",
    ]);
    expect(release["identifiers"]).toEqual([
      {
        type: "Matrix / Runout",
        value: "ILPS 9061 A-2U PORKY",
        description: null,
      },
    ]);
    expect(release["lowestPrice"]).toBe(45.5);
  });

  it("supports collection dryRun writes, protected folder guard, and local query filtering", async () => {
    const mockFetch = vi.fn<typeof fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/oauth/identity") {
        return Promise.resolve(
          Response.json({
            id: 99,
            username: "stc3033",
            resource_url: "https://api.discogs.com/users/stc3033",
          }),
        );
      }
      if (url.pathname === "/users/stc3033/collection/folders/0/releases") {
        return Promise.resolve(
          Response.json({
            pagination: { page: 1, pages: 1, per_page: 50, items: 2, urls: {} },
            releases: [
              {
                id: 1930553,
                instance_id: 501,
                folder_id: 1,
                rating: 5,
                notes: [{ field_id: 3, value: "Porky UK" }],
                basic_information: {
                  id: 1930553,
                  title: "Mr. Fantasy",
                  year: 1971,
                  resource_url: "https://api.discogs.com/releases/1930553",
                  artists: [{ name: "Traffic" }],
                  formats: [{ name: "Vinyl", descriptions: ["LP"] }],
                  labels: [{ name: "Island Records", catno: "ILPS 9061" }],
                },
              },
              {
                id: 249504,
                instance_id: 502,
                folder_id: 1,
                rating: 4,
                notes: [],
                basic_information: {
                  id: 249504,
                  title: "Kind Of Blue",
                  year: 1959,
                  resource_url: "https://api.discogs.com/releases/249504",
                  artists: [{ name: "Miles Davis" }],
                  formats: [{ name: "Vinyl", descriptions: ["LP"] }],
                  labels: [{ name: "Columbia", catno: "CS 8163" }],
                },
              },
            ],
          }),
        );
      }
      return Promise.reject(
        new Error(`Unexpected API request: ${url.pathname}`),
      );
    });

    const listResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "discogs_collection_read",
          arguments: { action: "list", query: "porky" },
        },
      },
      mockFetch,
    );
    const listParsed = parseToolPayload(listResp.json);
    expect(listParsed.isError).toBe(false);
    expect((listParsed.data["items"] as unknown[]).length).toBe(1);

    // Dry-run add must not invoke POST /collection/...
    const dryResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "discogs_collection_write",
          arguments: { action: "add", releaseId: 1930553, dryRun: true },
        },
      },
      mockFetch,
    );
    const dryParsed = parseToolPayload(dryResp.json);
    expect(dryParsed.isError).toBe(false);
    expect(dryParsed.data["dryRun"]).toBe(true);
    expect(dryParsed.data["folderId"]).toBe(1);

    // Protected folder rename must fail
    const protectedResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "discogs_collection_write",
          arguments: { action: "folder_rename", folderId: 1, name: "Oops" },
        },
      },
      mockFetch,
    );
    const protectedParsed = parseToolPayload(protectedResp.json);
    expect(protectedParsed.isError).toBe(true);
    expect((protectedParsed.data["error"] as { code: string }).code).toBe(
      "GROOVECTL_PROTECTED_FOLDER",
    );
  });

  it("merges listing updates via groovectl/core, guards Sold listings, and surfaces Seller Settings 404 hint", async () => {
    const mockFetch = vi.fn<typeof fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/marketplace/price_suggestions/1930553") {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (url.pathname === "/marketplace/listings/777") {
        return Promise.resolve(
          Response.json({
            id: 777,
            status: "Sold",
            price: { value: 45, currency: "GBP" },
            condition: "Very Good Plus (VG+)",
            seller: { username: "stc3033" },
            release: { id: 1930553, description: "Traffic - Mr. Fantasy" },
          }),
        );
      }
      if (url.pathname === "/marketplace/listings/888") {
        return Promise.resolve(
          Response.json({
            id: 888,
            status: "Draft",
            price: { value: 50, currency: "GBP" },
            original_price: { value: 50, curr_abbr: "GBP" },
            condition: "Near Mint (NM or M-)",
            sleeve_condition: "Very Good Plus (VG+)",
            comments: "Original insert",
            allow_offers: true,
            location: "Box A1",
            seller: { username: "stc3033" },
            release: { id: 1930553, description: "Traffic - Mr. Fantasy" },
          }),
        );
      }
      return Promise.reject(
        new Error(
          `Unexpected error leaking ${TEST_ENV.DISCOGS_TOKEN} and ${TEST_ENV.MCP_AUTH_PASSPHRASE}`,
        ),
      );
    });

    const suggestResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_pricing",
          arguments: { action: "price_suggestions", releaseId: 1930553 },
        },
      },
      mockFetch,
    );
    const suggestParsed = parseToolPayload(suggestResp.json);
    expect(suggestParsed.isError).toBe(true);
    expect(
      (suggestParsed.data["error"] as { remediation: string }).remediation,
    ).toContain("Seller Settings");

    // Sold listing without explicit status must be rejected by groovectl/core guard
    const soldResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_listing_write",
          arguments: { action: "update", listingId: 777, price: 60 },
        },
      },
      mockFetch,
    );
    const soldParsed = parseToolPayload(soldResp.json);
    expect(soldParsed.isError).toBe(true);
    expect((soldParsed.data["error"] as { code: string }).code).toBe(
      "GROOVECTL_LISTING_STATUS_REQUIRED",
    );

    // Draft listing dry-run merge preserves untouched fields (comments, location, sleeve_condition)
    const mergeResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_listing_write",
          arguments: {
            action: "update",
            listingId: 888,
            price: 55,
            dryRun: true,
          },
        },
      },
      mockFetch,
    );
    const mergeParsed = parseToolPayload(mergeResp.json);
    expect(mergeParsed.isError).toBe(false);
    expect(mergeParsed.data["mergedPayload"]).toEqual({
      release_id: 1930553,
      condition: "Near Mint (NM or M-)",
      sleeve_condition: "Very Good Plus (VG+)",
      price: 55,
      status: "Draft",
      comments: "Original insert",
      allow_offers: true,
      location: "Box A1",
    });

    // Secret redaction on unexpected upstream errors
    const secretLeakResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: {
          name: "discogs_release_get",
          arguments: { releaseId: 999999 },
        },
      },
      mockFetch,
    );
    const rawText = JSON.stringify(secretLeakResp.json);
    expect(rawText).not.toContain(TEST_ENV.DISCOGS_TOKEN);
    expect(rawText).not.toContain(TEST_ENV.MCP_AUTH_PASSPHRASE);
  });

  it("enforces discogs:write OAuth scope on write tools while allowing read tools", async () => {
    const mockFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          lowest_price: { value: 42, currency: "GBP" },
          num_for_sale: 5,
          blocked_from_sale: false,
        }),
      ),
    );

    const readResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_pricing",
          arguments: { action: "stats", releaseId: 1930553, currency: "GBP" },
        },
      },
      mockFetch,
      ["discogs:read"],
    );
    expect(parseToolPayload(readResp.json).isError).toBe(false);

    const writeResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "discogs_collection_write",
          arguments: { action: "add", releaseId: 1930553, dryRun: true },
        },
      },
      mockFetch,
      ["discogs:read"],
    );
    const writeParsed = parseToolPayload(writeResp.json);
    expect(writeParsed.isError).toBe(true);
    expect((writeParsed.data["error"] as { code: string }).code).toBe(
      "GROOVECTL_INSUFFICIENT_SCOPE",
    );
  });

  it("collectBounded does not flag truncation when total matching items exactly equal limit", async () => {
    async function* yieldItems(count: number) {
      for (let i = 1; i <= count; i += 1) {
        yield await Promise.resolve(i);
      }
    }

    const exact = await collectBounded(yieldItems(3), {
      limit: 3,
      perPage: 10,
    });
    expect(exact.items).toEqual([1, 2, 3]);
    expect(exact.truncated).toBe(false);
    expect(exact.hasMore).toBe(false);

    const overflow = await collectBounded(yieldItems(4), {
      limit: 3,
      perPage: 10,
    });
    expect(overflow.items).toEqual([1, 2, 3]);
    expect(overflow.truncated).toBe(true);
    expect(overflow.hasMore).toBe(true);
  });

  it("enforces read scopes, single-page limit slicing, and write input guards", async () => {
    const mockFetch = vi.fn<typeof fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/database/search") {
        return Promise.resolve(
          Response.json({
            pagination: { page: 1, pages: 1, per_page: 25, items: 2, urls: {} },
            results: [
              {
                id: 1,
                type: "release",
                title: "First",
                resource_url: "https://api.discogs.com/releases/1",
              },
              {
                id: 2,
                type: "release",
                title: "Second",
                resource_url: "https://api.discogs.com/releases/2",
              },
            ],
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected path: ${url.pathname}`));
    });

    // Token without discogs:read or discogs:write must be rejected even for read tools
    const noScopeResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: {
          name: "discogs_search",
          arguments: { q: "Kind of Blue" },
        },
      },
      mockFetch,
      [],
    );
    expect(parseToolPayload(noScopeResp.json).isError).toBe(true);
    expect(
      (parseToolPayload(noScopeResp.json).data["error"] as { code: string })
        .code,
    ).toBe("GROOVECTL_INSUFFICIENT_SCOPE");

    // Single-page limit slices results and marks truncated/hasMore
    const limitedResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: {
          name: "discogs_search",
          arguments: { q: "Kind of Blue", limit: 1 },
        },
      },
      mockFetch,
    );
    const limited = parseToolPayload(limitedResp.json);
    expect(limited.isError).toBe(false);
    expect(limited.data["items"]).toHaveLength(1);
    expect(limited.data["pagination"]).toMatchObject({
      mode: "page",
      returned: 1,
      hasMore: true,
      truncated: true,
    });

    // Empty search criteria rejected without calling Discogs
    const emptySearch = await postMcp(
      {
        jsonrpc: "2.0",
        id: 52,
        method: "tools/call",
        params: { name: "discogs_search", arguments: {} },
      },
      mockFetch,
    );
    expect(parseToolPayload(emptySearch.json).isError).toBe(true);

    // Empty listing update rejected before GET/POST
    const emptyListingUpdate = await postMcp(
      {
        jsonrpc: "2.0",
        id: 53,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_listing_write",
          arguments: { action: "update", listingId: 888 },
        },
      },
      mockFetch,
    );
    expect(
      (
        parseToolPayload(emptyListingUpdate.json).data["error"] as {
          code: string;
        }
      ).code,
    ).toBe("GROOVECTL_NO_UPDATE_FIELDS");

    // Blank order message rejected
    const blankOrderMsg = await postMcp(
      {
        jsonrpc: "2.0",
        id: 54,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_orders_write",
          arguments: { action: "message", orderId: "123-1", message: "   " },
        },
      },
      mockFetch,
    );
    expect(parseToolPayload(blankOrderMsg.json).isError).toBe(true);

    // Zero price rejected at runtime without emitting exclusiveMinimum
    const zeroFee = await postMcp(
      {
        jsonrpc: "2.0",
        id: 55,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_pricing",
          arguments: { action: "fee", price: 0, currency: "USD" },
        },
      },
      mockFetch,
    );
    expect(parseToolPayload(zeroFee.json).isError).toBe(true);

    const zeroListingUpdatePrice = await postMcp(
      {
        jsonrpc: "2.0",
        id: 57,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_listing_write",
          arguments: {
            action: "update",
            listingId: 888,
            price: 0,
            dryRun: true,
          },
        },
      },
      mockFetch,
    );
    expect(parseToolPayload(zeroListingUpdatePrice.json).isError).toBe(true);
    expect(
      (
        parseToolPayload(zeroListingUpdatePrice.json).data["error"] as {
          code: string;
        }
      ).code,
    ).toBe("GROOVECTL_INVALID_ARGUMENTS");
  });

  it("emits zero exclusiveMinimum keywords across all 15 tool JSON schemas for Gemini compatibility", async () => {
    const toolsResp = await postMcp({
      jsonrpc: "2.0",
      id: 60,
      method: "tools/list",
      params: {},
    });
    expect(toolsResp.status).toBe(200);
    const tools = (
      toolsResp.json["result"] as {
        tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
      }
    ).tools;
    expect(tools).toHaveLength(15);

    const foundExclusiveMinimum: string[] = [];
    const scanSchema = (node: unknown, path: string): void => {
      if (node === null || typeof node !== "object" || Array.isArray(node)) {
        return;
      }
      for (const [key, value] of Object.entries(
        node as Record<string, unknown>,
      )) {
        if (key === "exclusiveMinimum") {
          foundExclusiveMinimum.push(path);
        }
        if (
          key === "properties" &&
          value !== null &&
          typeof value === "object" &&
          !Array.isArray(value)
        ) {
          for (const [propName, propSchema] of Object.entries(
            value as Record<string, unknown>,
          )) {
            scanSchema(propSchema, `${path}.${propName}`);
          }
        } else {
          scanSchema(value, `${path}.${key}`);
        }
      }
    };

    for (const tool of tools) {
      scanSchema(tool.inputSchema, tool.name);
    }
    expect(foundExclusiveMinimum).toEqual([]);
  });

  it("accepts JSON-compatible Accept headers on POST /mcp while still rejecting explicit non-JSON Accept with 406", async () => {
    const pingBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 70,
      method: "ping",
    });

    for (const acceptHeader of [
      "application/json",
      "*/*",
      "application/*",
      "APPLICATION/JSON",
      undefined,
    ]) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (acceptHeader !== undefined) {
        headers["Accept"] = acceptHeader;
      }
      const response = await handleMcpRequest(
        new Request("https://groovectl-mcp.example.com/mcp", {
          method: "POST",
          headers,
          body: pingBody,
        }),
        TEST_ENV,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        jsonrpc: "2.0",
        id: 70,
        result: {},
      });
    }

    for (const rejectedAccept of [
      "text/plain",
      "text/event-stream",
      "application/json;q=0, */*",
    ]) {
      const response = await handleMcpRequest(
        new Request("https://groovectl-mcp.example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: rejectedAccept,
          },
          body: pingBody,
        }),
        TEST_ENV,
      );
      expect(response.status).toBe(406);
    }
  });

  it("exposes only official API actions on discogs_marketplace_browse and rejects action='offers'", async () => {
    const toolsResp = await postMcp({
      jsonrpc: "2.0",
      id: 80,
      method: "tools/list",
      params: {},
    });
    expect(toolsResp.status).toBe(200);
    const tools = (
      toolsResp.json["result"] as {
        tools: Array<{
          name: string;
          description?: string;
          inputSchema: {
            properties?: Record<string, { enum?: string[] }>;
          };
        }>;
      }
    ).tools;

    const browseTool = tools.find(
      (tool) => tool.name === "discogs_marketplace_browse",
    );
    expect(browseTool).toBeDefined();
    expect(browseTool?.inputSchema.properties?.["action"]?.enum).toEqual([
      "inventory",
      "listing_get",
    ]);

    const propertyNames = Object.keys(browseTool?.inputSchema.properties ?? {});
    for (const removedProp of [
      "releaseId",
      "shipsFrom",
      "minMedia",
      "minSleeve",
      "maxPrice",
      "minSellerRating",
      "includeUnavailable",
      "offerSort",
    ]) {
      expect(propertyNames).not.toContain(removedProp);
    }
    for (const keptProp of [
      "action",
      "listingId",
      "username",
      "currency",
      "inventoryStatus",
      "inventorySort",
      "sortOrder",
      "page",
      "perPage",
      "all",
      "limit",
    ]) {
      expect(propertyNames).toContain(keptProp);
    }

    const mockFetch = vi.fn<typeof fetch>();
    const rejectedOffers = await postMcp(
      {
        jsonrpc: "2.0",
        id: 81,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_browse",
          arguments: { action: "offers", releaseId: 1930553 },
        },
      },
      mockFetch,
    );
    const hasRpcError = rejectedOffers.json["error"] !== undefined;
    const hasToolError =
      (rejectedOffers.json["result"] as { isError?: boolean } | undefined)
        ?.isError === true;
    expect(hasRpcError || hasToolError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("supports official Marketplace pricing (stats/fee) and browse (inventory/listing_get) tools end-to-end", async () => {
    const seenUrls: string[] = [];
    const mockFetch = vi.fn<typeof fetch>((input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      seenUrls.push(`${url.origin}${url.pathname}${url.search}`);
      expect(url.origin).toBe("https://api.discogs.com");

      if (url.pathname === "/marketplace/stats/1930553") {
        return Promise.resolve(
          Response.json({
            lowest_price: { value: 42.5, currency: "GBP" },
            num_for_sale: 9,
            blocked_from_sale: false,
          }),
        );
      }
      if (url.pathname === "/marketplace/fee/50.00/GBP") {
        return Promise.resolve(
          Response.json({
            value: 4.5,
            currency: "GBP",
          }),
        );
      }
      if (url.pathname === "/users/vinyl_shop/inventory") {
        return Promise.resolve(
          Response.json({
            pagination: { page: 1, pages: 1, per_page: 25, items: 1, urls: {} },
            listings: [
              {
                id: 9001,
                status: "For Sale",
                price: { value: 55, currency: "GBP" },
                condition: "Near Mint (NM or M-)",
                sleeve_condition: "Very Good Plus (VG+)",
                ships_from: "United Kingdom",
                seller: { username: "vinyl_shop", stats: { rating: 100 } },
                release: {
                  id: 1930553,
                  description: "Traffic - Mr. Fantasy",
                  artist: "Traffic",
                  title: "Mr. Fantasy",
                  format: "LP, Album",
                  catalog_number: "ILPS 9061",
                  year: 1971,
                },
                resource_url:
                  "https://api.discogs.com/marketplace/listings/9001",
                uri: "https://www.discogs.com/sell/item/9001",
              },
            ],
          }),
        );
      }
      if (url.pathname === "/marketplace/listings/9001") {
        return Promise.resolve(
          Response.json({
            id: 9001,
            status: "For Sale",
            price: { value: 55, currency: "GBP" },
            condition: "Near Mint (NM or M-)",
            sleeve_condition: "Very Good Plus (VG+)",
            ships_from: "United Kingdom",
            seller: { username: "vinyl_shop", stats: { rating: 100 } },
            release: { id: 1930553, description: "Traffic - Mr. Fantasy" },
            resource_url: "https://api.discogs.com/marketplace/listings/9001",
            uri: "https://www.discogs.com/sell/item/9001",
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url.href}`));
    });

    const statsResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 82,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_pricing",
          arguments: { action: "stats", releaseId: 1930553, currency: "GBP" },
        },
      },
      mockFetch,
    );
    const statsParsed = parseToolPayload(statsResp.json);
    expect(statsParsed.isError).toBe(false);
    expect(statsParsed.data["stats"]).toEqual({
      releaseId: 1930553,
      lowestPrice: { value: 42.5, currency: "GBP" },
      numForSale: 9,
      blockedFromSale: false,
      resourceUrl: "https://api.discogs.com/marketplace/stats/1930553",
      marketplaceUrl: "https://www.discogs.com/sell/release/1930553",
    });

    const feeResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 83,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_pricing",
          arguments: { action: "fee", price: 50, currency: "GBP" },
        },
      },
      mockFetch,
    );
    const feeParsed = parseToolPayload(feeResp.json);
    expect(feeParsed.isError).toBe(false);
    expect(feeParsed.data["fee"]).toEqual({ value: 4.5, currency: "GBP" });

    const invResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 84,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_browse",
          arguments: {
            action: "inventory",
            username: "vinyl_shop",
            inventoryStatus: "For Sale",
            perPage: 25,
          },
        },
      },
      mockFetch,
    );
    const invParsed = parseToolPayload(invResp.json);
    expect(invParsed.isError).toBe(false);
    expect(invParsed.data["username"]).toBe("vinyl_shop");
    expect((invParsed.data["items"] as Array<{ id: number }>)[0]?.id).toBe(
      9001,
    );

    const listingResp = await postMcp(
      {
        jsonrpc: "2.0",
        id: 85,
        method: "tools/call",
        params: {
          name: "discogs_marketplace_browse",
          arguments: {
            action: "listing_get",
            listingId: 9001,
            currency: "GBP",
          },
        },
      },
      mockFetch,
    );
    const listingParsed = parseToolPayload(listingResp.json);
    expect(listingParsed.isError).toBe(false);
    expect(listingParsed.data["meta"]).toEqual({
      source: "official_api",
      apiVerified: true,
    });
    expect(
      (listingParsed.data["listing"] as { id: number; status: string }).id,
    ).toBe(9001);
    expect(seenUrls).toHaveLength(4);
  });

  it("keeps server instructions and evaluate_market_deal prompt strictly official-API-only", async () => {
    expect(GROOVECTL_MCP_INSTRUCTIONS).toContain("official Discogs API");
    expect(GROOVECTL_MCP_INSTRUCTIONS).toContain("marketplaceUrl");
    expect(GROOVECTL_MCP_INSTRUCTIONS).not.toContain('action="offers"');
    expect(GROOVECTL_MCP_INSTRUCTIONS).not.toContain(
      "GROOVECTL_MARKETPLACE_WEB_BLOCKED",
    );
    expect(GROOVECTL_MCP_INSTRUCTIONS).not.toContain("website_best_effort");

    const promptsResp = await postMcp({
      jsonrpc: "2.0",
      id: 86,
      method: "prompts/list",
      params: {},
    });
    const prompts = (
      promptsResp.json["result"] as {
        prompts: Array<{
          name: string;
          arguments?: Array<{ name: string }>;
        }>;
      }
    ).prompts;
    const marketPrompt = prompts.find((p) => p.name === "evaluate_market_deal");
    expect(marketPrompt).toBeDefined();
    const argNames = (marketPrompt?.arguments ?? []).map((arg) => arg.name);
    expect(argNames).toEqual(["releaseId", "currency", "listingId"]);

    const promptGetResp = await postMcp({
      jsonrpc: "2.0",
      id: 87,
      method: "prompts/get",
      params: {
        name: "evaluate_market_deal",
        arguments: {
          releaseId: "1930553",
          currency: "GBP",
          listingId: "9001",
        },
      },
    });
    expect(promptGetResp.status).toBe(200);
    const promptText =
      (
        promptGetResp.json["result"] as {
          messages: Array<{ content: { text: string } }>;
        }
      ).messages[0]?.content.text ?? "";
    expect(promptText).toContain("stats");
    expect(promptText).toContain("price_suggestions");
    expect(promptText).toContain("listing_get");
    expect(promptText).toContain("9001");
    expect(promptText).toContain("marketplaceUrl");
    expect(promptText).not.toContain("action='offers'");
    expect(promptText).not.toContain("website reads");
  });
});
