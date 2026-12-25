import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDiscogsRuntime,
  DEFAULT_DISCOGS_API_BASE_URL,
  DISCOGS_PROXY_SECRET_HEADER,
  formatToolError,
  redactSecrets,
  resolveDiscogsApiBaseUrl,
} from "../src/discogs/runtime.js";
import { handleMcpRequest } from "../src/mcp/handler.js";

function createMockKv() {
  const store = new Map<string, string>();
  const putOptions = new Map<string, KVNamespacePutOptions | undefined>();
  const get = vi.fn((key: string) => Promise.resolve(store.get(key) ?? null));
  const put = vi.fn(
    (key: string, value: string, options?: KVNamespacePutOptions) => {
      store.set(key, value);
      putOptions.set(key, options);
      return Promise.resolve();
    },
  );
  return {
    kv: { get, put } as unknown as Pick<KVNamespace, "get" | "put">,
    get,
    put,
    store,
    putOptions,
  };
}

describe("Discogs runtime proxy, KV username cache, and sanitized telemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates and normalizes DISCOGS_API_BASE_URL and rejects non-HTTPS remote URLs", () => {
    expect(resolveDiscogsApiBaseUrl(undefined)).toEqual({
      baseUrl: DEFAULT_DISCOGS_API_BASE_URL,
      isCustom: false,
    });
    expect(resolveDiscogsApiBaseUrl("   ")).toEqual({
      baseUrl: DEFAULT_DISCOGS_API_BASE_URL,
      isCustom: false,
    });
    expect(resolveDiscogsApiBaseUrl("https://api.discogs.com/")).toEqual({
      baseUrl: DEFAULT_DISCOGS_API_BASE_URL,
      isCustom: false,
    });
    expect(resolveDiscogsApiBaseUrl("https://relay.example.com///")).toEqual({
      baseUrl: "https://relay.example.com",
      isCustom: true,
    });
    expect(resolveDiscogsApiBaseUrl("http://127.0.0.1:8788/")).toEqual({
      baseUrl: "http://127.0.0.1:8788",
      isCustom: true,
    });
    expect(resolveDiscogsApiBaseUrl("http://localhost:8788")).toEqual({
      baseUrl: "http://localhost:8788",
      isCustom: true,
    });

    expect(() =>
      resolveDiscogsApiBaseUrl("http://relay.example.com"),
    ).toThrowError(/https:/u);
    expect(() =>
      resolveDiscogsApiBaseUrl("ftp://relay.example.com"),
    ).toThrowError(/https:/u);
    expect(() =>
      resolveDiscogsApiBaseUrl("https://user:pass@relay.example.com"),
    ).toThrowError(/credentials/u);
    expect(() =>
      resolveDiscogsApiBaseUrl("https://relay.example.com?foo=bar"),
    ).toThrowError(/query string/u);
    expect(() => resolveDiscogsApiBaseUrl("not-a-url")).toThrowError(
      /valid absolute URL/u,
    );
  });

  it("attaches X-Groovectl-Proxy-Secret ONLY when using a custom DISCOGS_API_BASE_URL and never to api.discogs.com", async () => {
    const proxySecret = "super-secret-relay-key-123456";
    const token = "discogs_token_secret_abc";

    // 1. Custom HTTPS relay -> header attached
    const customFetch = vi.fn<typeof fetch>((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      expect(url.origin).toBe("https://relay.example.com");
      expect(url.pathname).toBe("/oauth/identity");
      expect(headers.get(DISCOGS_PROXY_SECRET_HEADER)).toBe(proxySecret);
      expect(headers.get("authorization")).toBe(`Discogs token=${token}`);
      return Promise.resolve(
        Response.json({
          id: 1,
          username: "vinyl_owner",
          resource_url: "https://api.discogs.com/users/vinyl_owner",
        }),
      );
    });

    const customRuntime = createDiscogsRuntime({
      token,
      baseUrl: "https://relay.example.com/",
      proxySecret,
      fetch: customFetch,
    });
    expect(await customRuntime.resolveUsername()).toBe("vinyl_owner");
    expect(customFetch).toHaveBeenCalledTimes(1);

    // 2. Default api.discogs.com (omitted or explicit) -> header NEVER attached
    for (const defaultUrl of [undefined, "https://api.discogs.com/"]) {
      const defaultFetch = vi.fn<typeof fetch>((input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        const headers = new Headers(init?.headers);
        expect(url.origin).toBe("https://api.discogs.com");
        expect(headers.get(DISCOGS_PROXY_SECRET_HEADER)).toBeNull();
        return Promise.resolve(
          Response.json({
            id: 1,
            username: "vinyl_owner",
            resource_url: "https://api.discogs.com/users/vinyl_owner",
          }),
        );
      });

      const defaultRuntime = createDiscogsRuntime({
        token,
        ...(defaultUrl === undefined ? {} : { baseUrl: defaultUrl }),
        proxySecret,
        fetch: defaultFetch,
      });
      expect(await defaultRuntime.resolveUsername()).toBe("vinyl_owner");
      expect(defaultFetch).toHaveBeenCalledTimes(1);
    }
  });

  it("caches resolved username in OAUTH_KV (86400s TTL), fails open on KV errors, and honors DISCOGS_USERNAME override", async () => {
    const token = "discogs_token_kv_test_999";
    const { kv, get, put, store, putOptions } = createMockKv();
    const mockFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          id: 42,
          username: "cached_collector",
          resource_url: "https://api.discogs.com/users/cached_collector",
        }),
      ),
    );

    // First runtime misses KV, calls /oauth/identity once, and stores in KV
    const runtime1 = createDiscogsRuntime({ token, kv, fetch: mockFetch });
    expect(await runtime1.resolveUsername()).toBe("cached_collector");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    const [storedKey] = [...store.keys()];
    expect(storedKey).toMatch(/^discogs-username:[0-9a-f]{64}$/u);
    expect(store.get(storedKey ?? "")).toBe("cached_collector");
    expect(putOptions.get(storedKey ?? "")).toEqual({ expirationTtl: 86_400 });

    // Second runtime (simulating a new POST /mcp request) hits KV and skips /oauth/identity
    const runtime2 = createDiscogsRuntime({ token, kv, fetch: mockFetch });
    expect(await runtime2.resolveUsername()).toBe("cached_collector");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // DISCOGS_USERNAME override skips both KV and /oauth/identity
    const runtimeOverride = createDiscogsRuntime({
      token,
      username: "explicit_env_user",
      kv,
      fetch: mockFetch,
    });
    expect(await runtimeOverride.resolveUsername()).toBe("explicit_env_user");
    expect(await runtimeOverride.resolveUsername("arg_user")).toBe("arg_user");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // KV failures fail open and still resolve via /oauth/identity
    const brokenKv = {
      get: vi.fn(() => Promise.reject(new Error("KV read down"))),
      put: vi.fn(() => Promise.reject(new Error("KV write down"))),
    } as unknown as Pick<KVNamespace, "get" | "put">;
    const runtimeBrokenKv = createDiscogsRuntime({
      token,
      kv: brokenKv,
      fetch: mockFetch,
    });
    expect(await runtimeBrokenKv.resolveUsername()).toBe("cached_collector");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("emits sanitized structured console.warn telemetry on non-2xx upstream responses without leaking secrets", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const token = "secret_discogs_tok_429";
    const proxySecret = "secret_proxy_key_429_abcdef";

    const rateLimitedFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            message: `Rate limit hit with ${token} and ${proxySecret}`,
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-Discogs-Ratelimit": "60",
              "X-Discogs-Ratelimit-Used": "60",
              "X-Discogs-Ratelimit-Remaining": "0",
              "Retry-After": "60",
              "cf-mitigated": "challenge",
              "cf-ray": "abc123-TPE",
              server: "cloudflare",
            },
          },
        ),
      ),
    );

    const runtime = createDiscogsRuntime({
      token,
      baseUrl: "https://relay.example.com",
      proxySecret,
      maxRetries: 0,
      fetch: rateLimitedFetch,
    });

    await expect(runtime.resolveUsername()).rejects.toThrowError(
      /rate limit/iu,
    );

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const rawLog = String(warnSpy.mock.calls[0]?.[0] ?? "");
    expect(rawLog).not.toContain(token);
    expect(rawLog).not.toContain(proxySecret);
    expect(JSON.parse(rawLog)).toMatchObject({
      event: "discogs_upstream_error",
      method: "GET",
      path: "/oauth/identity",
      status: 429,
      ratelimit: "60",
      ratelimitUsed: "60",
      ratelimitRemaining: "0",
      retryAfter: "60",
      cfMitigated: "challenge",
      cfRay: "abc123-TPE",
      server: "cloudflare",
      contentType: "application/json",
      viaProxy: true,
    });
  });

  it("redacts DISCOGS_PROXY_SECRET in tool errors and redactSecrets helper", async () => {
    const proxySecret = "very-secret-proxy-header-987654";
    const token = "very-secret-discogs-token-123456";
    const passphrase = "very-secret-owner-passphrase-456";

    expect(
      redactSecrets(`leaked ${proxySecret} and ${token}`, [token, proxySecret]),
    ).toBe("leaked [REDACTED] and [REDACTED]");

    const formatted = formatToolError(
      new Error(`Upstream error mentioning ${proxySecret}`),
      [token, proxySecret],
    );
    expect(JSON.stringify(formatted)).not.toContain(proxySecret);
    expect(JSON.stringify(formatted)).toContain("[REDACTED]");

    const explodingFetch = vi.fn<typeof fetch>(() =>
      Promise.reject(
        new Error(
          `Relay failure with ${proxySecret}, ${token}, and ${passphrase}`,
        ),
      ),
    );

    const response = await handleMcpRequest(
      new Request("https://groovectl-mcp.example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "discogs_release_get",
            arguments: { releaseId: 1930553 },
          },
        }),
      }),
      {
        DISCOGS_TOKEN: token,
        MCP_AUTH_PASSPHRASE: passphrase,
        DISCOGS_API_BASE_URL: "https://relay.example.com",
        DISCOGS_PROXY_SECRET: proxySecret,
      },
      { fetch: explodingFetch, maxRetries: 0 },
    );

    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).not.toContain(proxySecret);
    expect(bodyText).not.toContain(token);
    expect(bodyText).not.toContain(passphrase);
  });

  it("supports multi-page listAll pagination through a custom relay while still blocking non-Discogs pagination.urls.next", async () => {
    const proxySecret = "relay-pagination-secret-123456";
    const token = "discogs_token_pagination_abc";
    const seenUrls: string[] = [];

    const pagedFetch = vi.fn<typeof fetch>((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      seenUrls.push(url.href);
      expect(url.origin).toBe("https://relay.example.com");
      expect(headers.get(DISCOGS_PROXY_SECRET_HEADER)).toBe(proxySecret);
      expect(headers.get("authorization")).toBe(`Discogs token=${token}`);

      const page = url.searchParams.get("page");
      if (page === "2") {
        return Promise.resolve(
          Response.json({
            pagination: { page: 2, pages: 2, per_page: 1, items: 2, urls: {} },
            releases: [
              {
                id: 249504,
                instance_id: 2,
                folder_id: 1,
                rating: 5,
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

      return Promise.resolve(
        Response.json({
          pagination: {
            page: 1,
            pages: 2,
            per_page: 1,
            items: 2,
            urls: {
              next: "https://api.discogs.com/users/vinyl_owner/collection/folders/0/releases?per_page=1&page=2",
            },
          },
          releases: [
            {
              id: 1930553,
              instance_id: 1,
              folder_id: 1,
              rating: 5,
              notes: [],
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
          ],
        }),
      );
    });

    const runtime = createDiscogsRuntime({
      token,
      baseUrl: "https://relay.example.com/",
      proxySecret,
      fetch: pagedFetch,
    });

    const collected = [];
    for await (const item of runtime.collection.listAll("vinyl_owner", 0, {
      per_page: 1,
    })) {
      collected.push(item.id);
    }
    expect(collected).toEqual([1930553, 249504]);
    expect(seenUrls).toEqual([
      "https://relay.example.com/users/vinyl_owner/collection/folders/0/releases?per_page=1",
      "https://relay.example.com/users/vinyl_owner/collection/folders/0/releases?per_page=1&page=2",
    ]);

    // A non-Discogs pagination.urls.next must still be rejected by DiscogsClient
    const unsafeNextFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          pagination: {
            page: 1,
            pages: 2,
            per_page: 1,
            items: 2,
            urls: {
              next: "https://evil.example.com/users/vinyl_owner/collection/folders/0/releases?page=2",
            },
          },
          releases: [
            {
              id: 1930553,
              instance_id: 1,
              folder_id: 1,
              rating: 5,
              notes: [],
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
          ],
        }),
      ),
    );
    const unsafeRuntime = createDiscogsRuntime({
      token,
      baseUrl: "https://relay.example.com/",
      proxySecret,
      fetch: unsafeNextFetch,
    });
    const iterateUnsafe = async () => {
      for await (const _item of unsafeRuntime.collection.listAll(
        "vinyl_owner",
        0,
        { per_page: 1 },
      )) {
        // consume generator to trigger next page fetch
      }
    };
    await expect(iterateUnsafe()).rejects.toMatchObject({
      code: "GROOVECTL_UNSAFE_PAGINATION_URL",
    });
    expect(unsafeNextFetch).toHaveBeenCalledTimes(1);
  });
});
