import fs from "node:fs";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createRelayHandler,
  createRelayServer,
  resolveUpstreamUrl,
  verifySecretConstantTime,
} from "../relay/discogs-relay.mjs";
import {
  extractQuickTunnelUrl,
  loadOrCreateProxySecret,
  redactValue,
  resolveWranglerConfig,
  waitForTunnelDnsViaDoh,
  waitForTunnelHealth,
} from "../relay/run-quick-tunnel.mjs";

const TEST_SECRET = "test-discogs-proxy-secret-0123456789";

async function startServer(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(address.port)}`;
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function sendRawHttpRequest(
  baseUrl: string,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  const parsed = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("Discogs clean-IP relay (relay/discogs-relay.mjs)", () => {
  const serversToClose: Server[] = [];

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const server = serversToClose.pop();
      if (server !== undefined) {
        await stopServer(server);
      }
    }
  });

  it("fails closed if secret is missing or shorter than 16 chars and verifies secret in constant time", () => {
    expect(() => createRelayHandler({ secret: "" })).toThrowError(
      /at least 16/u,
    );
    expect(() =>
      createRelayHandler({ secret: "too-short-15chr" }),
    ).toThrowError(/at least 16/u);
    expect(() => createRelayServer({ secret: "short" })).toThrowError(
      /at least 16/u,
    );

    expect(verifySecretConstantTime(TEST_SECRET, TEST_SECRET)).toBe(true);
    expect(verifySecretConstantTime("wrong", TEST_SECRET)).toBe(false);
    expect(verifySecretConstantTime("", TEST_SECRET)).toBe(false);
  });

  it("rejects protocol-relative URLs, backslashes, control chars, and cross-origin targets", () => {
    expect(resolveUpstreamUrl("/oauth/identity")?.href).toBe(
      "https://api.discogs.com/oauth/identity",
    );
    expect(resolveUpstreamUrl("/database/search?q=miles+davis")?.href).toBe(
      "https://api.discogs.com/database/search?q=miles+davis",
    );
    expect(resolveUpstreamUrl("//evil.example.com/steal")).toBeNull();
    expect(resolveUpstreamUrl("/\\evil.example.com/steal")).toBeNull();
    expect(resolveUpstreamUrl("https://evil.example.com/steal")).toBeNull();
    expect(resolveUpstreamUrl("/oauth/identity\r\nX-Injected: 1")).toBeNull();
  });

  it("serves GET /healthz without secret and rejects unauthorized requests with 401", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    const relay = createRelayServer({
      secret: TEST_SECRET,
      fetchImpl: mockFetch,
      logger: () => {},
    });
    serversToClose.push(relay);
    const baseUrl = await startServer(relay);

    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toEqual({
      status: "ok",
      service: "groovectl-discogs-relay",
    });

    const missingSecret = await fetch(`${baseUrl}/oauth/identity`);
    expect(missingSecret.status).toBe(401);

    const wrongSecret = await fetch(`${baseUrl}/oauth/identity`, {
      headers: { "X-Groovectl-Proxy-Secret": "wrong-secret-value-000000" },
    });
    expect(wrongSecret.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("blocks SSRF paths (//evil.com, backslashes) and unsupported methods before calling upstream", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    const relay = createRelayServer({
      secret: TEST_SECRET,
      fetchImpl: mockFetch,
      logger: () => {},
    });
    serversToClose.push(relay);
    const baseUrl = await startServer(relay);

    const protoRel = await sendRawHttpRequest(baseUrl, {
      method: "GET",
      path: "//evil.example.com/pwn",
      headers: { "X-Groovectl-Proxy-Secret": TEST_SECRET },
    });
    expect(protoRel.status).toBe(400);

    const backslash = await sendRawHttpRequest(baseUrl, {
      method: "GET",
      path: "/\\evil.example.com/pwn",
      headers: { "X-Groovectl-Proxy-Secret": TEST_SECRET },
    });
    expect(backslash.status).toBe(400);

    const unsupportedMethod = await sendRawHttpRequest(baseUrl, {
      method: "PATCH",
      path: "/oauth/identity",
      headers: { "X-Groovectl-Proxy-Secret": TEST_SECRET },
    });
    expect(unsupportedMethod.status).toBe(405);
    expect(unsupportedMethod.headers["allow"]).toBe(
      "GET, POST, PUT, DELETE, HEAD",
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("strips proxy/cookie/Cloudflare headers, preserves Discogs headers, and forwards upstream responses cleanly", async () => {
    let capturedHeaders: http.IncomingHttpHeaders = {};
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedBody = "";

    const mockUpstream = http.createServer((req, res) => {
      capturedHeaders = req.headers;
      capturedUrl = req.url ?? "";
      capturedMethod = req.method ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        capturedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-Discogs-Ratelimit": "60",
          "X-Discogs-Ratelimit-Used": "1",
          "X-Discogs-Ratelimit-Remaining": "59",
          "Set-Cookie": "__cf_bm=should-not-forward",
        });
        res.end(JSON.stringify({ ok: true, id: 1930553 }));
      });
    });
    serversToClose.push(mockUpstream);
    const upstreamOrigin = await startServer(mockUpstream);

    const logs: string[] = [];
    const relay = createRelayServer({
      secret: TEST_SECRET,
      upstreamOrigin,
      logger: (line) => logs.push(line),
    });
    serversToClose.push(relay);
    const relayBaseUrl = await startServer(relay);

    const discogsToken = "fake-discogs-token-for-relay-test";
    const resp = await fetch(
      `${relayBaseUrl}/users/tester/collection/folders?page=1`,
      {
        method: "POST",
        headers: {
          "X-Groovectl-Proxy-Secret": TEST_SECRET,
          Authorization: `Discogs token=${discogsToken}`,
          "User-Agent": "GroovectlMCP/0.1.0 (+https://example.com)",
          Accept: "application/vnd.discogs.v2.discogs+json",
          "Content-Type": "application/json",
          Cookie: "session=must-strip",
          "CF-Connecting-IP": "1.2.3.4",
          "CF-Ray": "ray-123",
          "X-Forwarded-For": "5.6.7.8",
          "X-Real-IP": "9.10.11.12",
        },
        body: JSON.stringify({ name: "Jazz" }),
      },
    );

    expect(resp.status).toBe(200);
    expect(resp.headers.get("cache-control")).toBe("no-store");
    expect(resp.headers.get("x-discogs-ratelimit")).toBe("60");
    expect(resp.headers.get("x-discogs-ratelimit-used")).toBe("1");
    expect(resp.headers.get("x-discogs-ratelimit-remaining")).toBe("59");
    expect(resp.headers.get("set-cookie")).toBeNull();
    expect(await resp.json()).toEqual({ ok: true, id: 1930553 });

    expect(capturedMethod).toBe("POST");
    expect(capturedUrl).toBe("/users/tester/collection/folders?page=1");
    expect(capturedBody).toBe('{"name":"Jazz"}');
    expect(capturedHeaders["authorization"]).toBe(
      `Discogs token=${discogsToken}`,
    );
    expect(capturedHeaders["user-agent"]).toBe(
      "GroovectlMCP/0.1.0 (+https://example.com)",
    );
    expect(capturedHeaders["accept"]).toBe(
      "application/vnd.discogs.v2.discogs+json",
    );
    expect(capturedHeaders["content-type"]).toBe("application/json");
    expect(capturedHeaders["x-groovectl-proxy-secret"]).toBeUndefined();
    expect(capturedHeaders["cookie"]).toBeUndefined();
    expect(capturedHeaders["cf-connecting-ip"]).toBeUndefined();
    expect(capturedHeaders["cf-ray"]).toBeUndefined();
    expect(capturedHeaders["x-forwarded-for"]).toBeUndefined();
    expect(capturedHeaders["x-real-ip"]).toBeUndefined();

    // Logs must never contain secret, token, or query string
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("[POST /users/tester/collection/folders -> 200");
    expect(logs[0]).toContain("remaining=59");
    expect(logs[0]).not.toContain(TEST_SECRET);
    expect(logs[0]).not.toContain(discogsToken);
    expect(logs[0]).not.toContain("page=1");
  });

  it("enforces the 1 MiB request body limit (both declared and chunked) with HTTP 413 and uses redirect: manual", async () => {
    const mockFetch = vi.fn<typeof fetch>((_input, init) => {
      expect(init?.redirect).toBe("manual");
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example.com/redirect" },
        }),
      );
    });
    const relay = createRelayServer({
      secret: TEST_SECRET,
      fetchImpl: mockFetch,
      logger: () => {},
    });
    serversToClose.push(relay);
    const baseUrl = await startServer(relay);

    // Declared oversized payload -> 413
    const oversized = Buffer.alloc(1024 * 1024 + 1, "a");
    const resp = await sendRawHttpRequest(baseUrl, {
      method: "POST",
      path: "/marketplace/listings",
      headers: {
        "X-Groovectl-Proxy-Secret": TEST_SECRET,
        "Content-Type": "application/json",
      },
      body: oversized,
    });
    expect(resp.status).toBe(413);

    // Chunked (no Content-Length) oversized payload -> 413
    const chunkedResp = await sendRawHttpRequest(baseUrl, {
      method: "POST",
      path: "/marketplace/listings",
      headers: {
        "X-Groovectl-Proxy-Secret": TEST_SECRET,
        "Content-Type": "application/json",
        "Transfer-Encoding": "chunked",
      },
      body: oversized,
    });
    expect(chunkedResp.status).toBe(413);
    expect(mockFetch).not.toHaveBeenCalled();

    // Upstream 302 is NOT followed (redirect: "manual")
    const redir = await fetch(`${baseUrl}/releases/1`, {
      headers: { "X-Groovectl-Proxy-Secret": TEST_SECRET },
      redirect: "manual",
    });
    expect(redir.status).toBe(302);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("Quick Tunnel supervisor helpers (relay/run-quick-tunnel.mjs)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("extracts valid trycloudflare.com URLs and ignores api.trycloudflare.com", () => {
    expect(
      extractQuickTunnelUrl(
        "|  https://swift-vinyl-crate-42.trycloudflare.com  |",
      ),
    ).toBe("https://swift-vinyl-crate-42.trycloudflare.com");
    expect(
      extractQuickTunnelUrl(
        "INF Requesting https://api.trycloudflare.com/tunnel",
      ),
    ).toBeNull();
    expect(
      extractQuickTunnelUrl(
        "https://api.trycloudflare.com then https://clean-egress-relay.trycloudflare.com",
      ),
    ).toBe("https://clean-egress-relay.trycloudflare.com");
    expect(extractQuickTunnelUrl("no url here")).toBeNull();
  });

  it("loads env secret, auto-generates 0600 secret file when missing, and reuses existing file", () => {
    expect(loadOrCreateProxySecret({ envSecret: `  ${TEST_SECRET}  ` })).toBe(
      TEST_SECRET,
    );
    expect(() =>
      loadOrCreateProxySecret({ envSecret: "too-short" }),
    ).toThrowError(/at least 16/u);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "groovectl-relay-"));
    tempDirs.push(tmpRoot);
    const secretFile = path.join(tmpRoot, "nested", "proxy.secret");

    const generated = loadOrCreateProxySecret({ secretFilePath: secretFile });
    expect(generated).toMatch(/^[0-9a-f]{64}$/u);
    const fileMode = fs.statSync(secretFile).mode & 0o777;
    const dirMode = fs.statSync(path.dirname(secretFile)).mode & 0o777;
    expect(fileMode).toBe(0o600);
    expect(dirMode).toBe(0o700);

    // Second call reuses the exact persisted secret
    expect(loadOrCreateProxySecret({ secretFilePath: secretFile })).toBe(
      generated,
    );
  });

  it("resolves wrangler config, redacts secrets, and polls /healthz until HTTP 200", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "groovectl-cfg-"));
    tempDirs.push(tmpRoot);

    expect(resolveWranglerConfig({ repoRoot: tmpRoot })).toBe("wrangler.jsonc");
    fs.writeFileSync(path.join(tmpRoot, "wrangler.local.jsonc"), "{}");
    expect(resolveWranglerConfig({ repoRoot: tmpRoot })).toBe(
      "wrangler.local.jsonc",
    );
    expect(
      resolveWranglerConfig({
        repoRoot: tmpRoot,
        configuredPath: "custom.jsonc",
      }),
    ).toBe("custom.jsonc");

    expect(redactValue(`error leaking ${TEST_SECRET}`, [TEST_SECRET])).toBe(
      "error leaking [REDACTED]",
    );

    let calls = 0;
    const mockFetch = vi.fn<typeof fetch>(() => {
      calls += 1;
      if (calls < 3) {
        return Promise.resolve(new Response("starting", { status: 530 }));
      }
      return Promise.resolve(Response.json({ status: "ok" }, { status: 200 }));
    });
    const attempts = await waitForTunnelHealth(
      "https://example-tunnel.trycloudflare.com",
      {
        maxAttempts: 5,
        delayMs: 1,
        fetchImpl: mockFetch,
        sleepImpl: () => Promise.resolve(),
      },
    );
    expect(attempts).toBe(3);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // DoH preflight waits until Status === 0 with an Answer record
    let dohCalls = 0;
    const mockDohFetch = vi.fn<typeof fetch>(() => {
      dohCalls += 1;
      if (dohCalls < 2) {
        return Promise.resolve(Response.json({ Status: 3 }));
      }
      return Promise.resolve(
        Response.json({ Status: 0, Answer: [{ data: "104.16.1.1" }] }),
      );
    });
    expect(
      await waitForTunnelDnsViaDoh("example-tunnel.trycloudflare.com", {
        maxAttempts: 5,
        delayMs: 1,
        fetchImpl: mockDohFetch,
        sleepImpl: () => Promise.resolve(),
      }),
    ).toBe(true);
    expect(mockDohFetch).toHaveBeenCalledTimes(2);
  });
});
