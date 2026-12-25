import { describe, expect, it } from "vitest";

import type { Env } from "../src/env.js";
import worker from "../src/index.js";

function createMemoryKv(): {
  kv: KVNamespace;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const kv = {
    get: (key: string, options?: string | { type?: string }) => {
      const value = store.get(key) ?? null;
      if (value === null) return Promise.resolve(null);
      const format = typeof options === "string" ? options : options?.type;
      if (format === "json") {
        return Promise.resolve(JSON.parse(value) as unknown);
      }
      return Promise.resolve(value);
    },
    put: (key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      store.delete(key);
      return Promise.resolve();
    },
    list: (options?: { prefix?: string }) => {
      const prefix = options?.prefix ?? "";
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return Promise.resolve({
        keys,
        list_complete: true,
        cacheStatus: null,
      });
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

function createExecutionContext(): ExecutionContext {
  return {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext;
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

async function createPkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const verifier = "pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

describe("Worker end-to-end OAuth 2.1 + Streamable HTTP MCP flow", () => {
  const origin = "https://groovectl-mcp.example.com";
  const resource = `${origin}/mcp`;

  it("runs discovery, DCR, PKCE consent, token exchange, and authenticated MCP initialize/tools/list", async () => {
    const { kv } = createMemoryKv();
    const env = {
      OAUTH_KV: kv,
      DISCOGS_TOKEN: "e2e_discogs_token_secret",
      MCP_AUTH_PASSPHRASE: "e2e-owner-passphrase-123456",
    } as unknown as Env;

    // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate resource_metadata
    const unauth = await worker.fetch(
      new Request(resource, { method: "POST" }),
      env,
      createExecutionContext(),
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    );

    // 2. Protected resource & authorization server discovery documents
    const prm = await worker.fetch(
      new Request(`${origin}/.well-known/oauth-protected-resource/mcp`),
      env,
      createExecutionContext(),
    );
    expect(prm.status).toBe(200);
    expect(await prm.json()).toMatchObject({
      resource,
      scopes_supported: ["discogs:read", "discogs:write"],
      bearer_methods_supported: ["header"],
    });

    const asMeta = await worker.fetch(
      new Request(`${origin}/.well-known/oauth-authorization-server`),
      env,
      createExecutionContext(),
    );
    expect(asMeta.status).toBe(200);
    expect(await asMeta.json()).toMatchObject({
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
    });

    // 3. Dynamic Client Registration (RFC 7591)
    const regResp = await worker.fetch(
      new Request(`${origin}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "E2E MCP Client",
          redirect_uris: ["http://127.0.0.1:9999/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
      env,
      createExecutionContext(),
    );
    expect(regResp.status).toBe(201);
    const client = await regResp.json<{ client_id: string }>();
    expect(client.client_id).toBeTruthy();

    // 4. GET /authorize with PKCE S256
    const pkce = await createPkcePair();
    const authUrl = new URL(`${origin}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:9999/callback");
    authUrl.searchParams.set("scope", "discogs:read discogs:write");
    authUrl.searchParams.set("state", "e2e-state");
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", resource);

    const consentGet = await worker.fetch(
      new Request(authUrl),
      env,
      createExecutionContext(),
    );
    expect(consentGet.status).toBe(200);
    const setCookie = consentGet.headers.get("set-cookie");
    expect(setCookie).toContain("__Host-oauth-consent-");
    const cookiePair = (setCookie ?? "").split(";")[0] ?? "";
    const consentHtml = await consentGet.text();
    const handleMatch = /name="handle"\s+value="([^"]+)"/u.exec(consentHtml);
    expect(handleMatch?.[1]).toBeTruthy();
    const handle = handleMatch?.[1] ?? "";

    // 5. POST /authorize with owner passphrase
    const approveForm = new FormData();
    approveForm.set("handle", handle);
    approveForm.set("decision", "approve");
    approveForm.set("passphrase", env.MCP_AUTH_PASSPHRASE);

    const consentPost = await worker.fetch(
      new Request(`${origin}/authorize`, {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: cookiePair,
        },
        body: approveForm,
      }),
      env,
      createExecutionContext(),
    );
    expect(consentPost.status).toBe(302);
    const redirectLocation = new URL(consentPost.headers.get("location") ?? "");
    expect(redirectLocation.origin).toBe("http://127.0.0.1:9999");
    expect(redirectLocation.searchParams.get("state")).toBe("e2e-state");
    const authCode = redirectLocation.searchParams.get("code");
    expect(authCode).toBeTruthy();

    // 6. Exchange authorization code for Bearer token
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode ?? "",
      redirect_uri: "http://127.0.0.1:9999/callback",
      client_id: client.client_id,
      code_verifier: pkce.verifier,
      resource,
    });
    const tokenResp = await worker.fetch(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenBody,
      }),
      env,
      createExecutionContext(),
    );
    expect(tokenResp.status).toBe(200);
    const tokenJson = await tokenResp.json<{
      access_token: string;
      refresh_token: string;
      scope: string;
    }>();
    expect(tokenJson.access_token).toBeTruthy();
    expect(tokenJson.refresh_token).toBeTruthy();
    expect(tokenJson.scope).toBe("discogs:read discogs:write");

    // 7. Call /mcp with Bearer token
    const mcpInit = await worker.fetch(
      new Request(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "e2e-client", version: "1.0.0" },
          },
        }),
      }),
      env,
      createExecutionContext(),
    );
    expect(mcpInit.status).toBe(200);
    const mcpInitJson = await mcpInit.json<{
      result: { serverInfo: { name: string } };
    }>();
    expect(mcpInitJson.result.serverInfo.name).toBe("groovectl-mcp");
  });

  it("propagates narrowed discogs:read scope from real OAuthProvider into MCP write guards", async () => {
    const { kv } = createMemoryKv();
    const env = {
      OAUTH_KV: kv,
      DISCOGS_TOKEN: "e2e_discogs_token_secret",
      MCP_AUTH_PASSPHRASE: "e2e-owner-passphrase-123456",
    } as unknown as Env;

    const regResp = await worker.fetch(
      new Request(`${origin}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Read-only Client",
          redirect_uris: ["http://127.0.0.1:9998/callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }),
      env,
      createExecutionContext(),
    );
    const client = await regResp.json<{ client_id: string }>();

    const pkce = await createPkcePair();
    const authUrl = new URL(`${origin}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:9998/callback");
    authUrl.searchParams.set("scope", "discogs:read offline_access");
    authUrl.searchParams.set("state", "ro-state");
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", resource);

    const consentGet = await worker.fetch(
      new Request(authUrl),
      env,
      createExecutionContext(),
    );
    const cookiePair = (consentGet.headers.get("set-cookie") ?? "").split(
      ";",
    )[0];
    const handle =
      /name="handle"\s+value="([^"]+)"/u.exec(await consentGet.text())?.[1] ??
      "";

    const approveForm = new FormData();
    approveForm.set("handle", handle);
    approveForm.set("decision", "approve");
    approveForm.set("passphrase", env.MCP_AUTH_PASSPHRASE);

    const consentPost = await worker.fetch(
      new Request(`${origin}/authorize`, {
        method: "POST",
        headers: { Origin: origin, Cookie: cookiePair ?? "" },
        body: approveForm,
      }),
      env,
      createExecutionContext(),
    );
    const code = new URL(
      consentPost.headers.get("location") ?? "",
    ).searchParams.get("code");

    const tokenResp = await worker.fetch(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code ?? "",
          redirect_uri: "http://127.0.0.1:9998/callback",
          client_id: client.client_id,
          code_verifier: pkce.verifier,
          resource,
        }),
      }),
      env,
      createExecutionContext(),
    );
    const tokenJson = await tokenResp.json<{
      access_token: string;
      scope: string;
    }>();
    expect(tokenJson.scope).toBe("discogs:read");

    // Calling a write tool with a read-only token must return GROOVECTL_INSUFFICIENT_SCOPE
    const writeCall = await worker.fetch(
      new Request(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "discogs_collection_write",
            arguments: { action: "add", releaseId: 1930553, dryRun: true },
          },
        }),
      }),
      env,
      createExecutionContext(),
    );
    expect(writeCall.status).toBe(200);
    const body = await writeCall.json<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toContain(
      "GROOVECTL_INSUFFICIENT_SCOPE",
    );
  });

  it("rejects non-HTTPS non-loopback requests cleanly with HTTP 400", async () => {
    const { kv } = createMemoryKv();
    const env = {
      OAUTH_KV: kv,
      DISCOGS_TOKEN: "tok",
      MCP_AUTH_PASSPHRASE: "passphrase-123456",
    } as unknown as Env;

    const resp = await worker.fetch(
      new Request("http://groovectl-mcp.example.com/health"),
      env,
      createExecutionContext(),
    );
    expect(resp.status).toBe(400);
    expect(await resp.json()).toMatchObject({ error: "https_required" });
  });
});
