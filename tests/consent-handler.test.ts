import type {
  AuthRequest,
  ConsentDescription,
  OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { describe, expect, it, vi } from "vitest";

import {
  escapeHtml,
  handleConsentRequest,
  verifyPassphraseConstantTime,
} from "../src/auth/consent-handler.js";
import type { Env } from "../src/env.js";

function createMockEnv(scopeOverride?: string[]) {
  const kvStore = new Map<string, string>();
  const authRequest: AuthRequest = {
    responseType: "code",
    clientId: "client-123",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    scope: scopeOverride ?? ["discogs:read", "discogs:write"],
    state: "state-xyz",
  };

  const description: ConsentDescription = {
    clientId: "client-123",
    clientName: '<script>alert("xss")</script>Claude',
    redirectUri: "http://127.0.0.1:4321/callback",
    redirectHost: "127.0.0.1",
    redirectIsLoopback: true,
    scope: ["discogs:read", "<b>write</b>"],
  };

  const mocks = {
    parseAuthRequest: vi.fn(() => Promise.resolve(authRequest)),
    describeConsent: vi.fn(() => Promise.resolve(description)),
    beginConsent: vi.fn(() =>
      Promise.resolve({
        handle: "consent-handle-abc",
        headers: new Headers({
          "Set-Cookie":
            "__Host-oauth-consent-abc=hash; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600",
          "Cache-Control": "no-store",
        }),
      }),
    ),
    approveConsent: vi.fn(() =>
      Promise.resolve({
        request: authRequest,
        headers: new Headers({
          "Set-Cookie":
            "__Host-oauth-consent-abc=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
        }),
      }),
    ),
    denyConsent: vi.fn(() =>
      Promise.resolve({
        request: authRequest,
        redirectTo:
          "https://claude.ai/api/mcp/auth_callback?error=access_denied&state=state-xyz",
        headers: new Headers({
          Location:
            "https://claude.ai/api/mcp/auth_callback?error=access_denied&state=state-xyz",
          "Set-Cookie":
            "__Host-oauth-consent-abc=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
        }),
      }),
    ),
    completeAuthorization: vi.fn(() =>
      Promise.resolve({
        redirectTo:
          "https://claude.ai/api/mcp/auth_callback?code=authcode999&state=state-xyz",
      }),
    ),
  };

  const kvMock = {
    get: vi.fn((key: string) => Promise.resolve(kvStore.get(key) ?? null)),
    put: vi.fn((key: string, value: string) => {
      kvStore.set(key, value);
      return Promise.resolve();
    }),
    delete: vi.fn((key: string) => {
      kvStore.delete(key);
      return Promise.resolve();
    }),
  };

  const env: Env = {
    OAUTH_KV: kvMock as unknown as KVNamespace,
    OAUTH_PROVIDER: mocks as unknown as OAuthHelpers,
    DISCOGS_TOKEN: "secret_discogs_tok_abc",
    MCP_AUTH_PASSPHRASE: "correct-horse-battery-staple",
  };

  return { env, mocks, kvStore };
}

const CONSENT_COOKIE = "__Host-oauth-consent-abc=hash";

async function startConsentSession(env: Env): Promise<void> {
  const response = await handleConsentRequest(
    new Request(
      "https://groovectl-mcp.example.com/authorize?client_id=client-123&response_type=code",
    ),
    env,
  );
  expect(response.status).toBe(200);
}

describe("OAuth 2.1 consent handler & security", () => {
  it("verifies passphrases in constant time across lengths and Unicode", async () => {
    expect(await verifyPassphraseConstantTime("secret-🔑", "secret-🔑")).toBe(
      true,
    );
    expect(await verifyPassphraseConstantTime("secret", "secret-longer")).toBe(
      false,
    );
    expect(await verifyPassphraseConstantTime("", "")).toBe(false);
  });

  it("escapes HTML special characters safely", () => {
    expect(escapeHtml(`<img src="x" onerror='y'>&`)).toBe(
      "&lt;img src=&quot;x&quot; onerror=&#39;y&#39;&gt;&amp;",
    );
  });

  it("serves / and /health without exposing secrets", async () => {
    const { env } = createMockEnv();

    const home = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/"),
      env,
    );
    expect(home.status).toBe(200);
    const homeHtml = await home.text();
    expect(homeHtml).toContain("groovectl-mcp");
    expect(homeHtml).toContain("/.well-known/oauth-protected-resource/mcp");
    expect(homeHtml).not.toContain("DISCOGS_TOKEN:");
    expect(homeHtml).not.toContain(env.DISCOGS_TOKEN);
    expect(homeHtml).not.toContain(env.MCP_AUTH_PASSPHRASE);

    const health = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/health"),
      env,
    );
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toEqual({
      status: "ok",
      server: "groovectl-mcp",
      version: "0.1.0",
    });
  });

  it("escapes untrusted client metadata, shows loopback warning, and enforces security headers on GET /authorize", async () => {
    const { env } = createMockEnv();
    const response = await handleConsentRequest(
      new Request(
        "https://groovectl-mcp.example.com/authorize?client_id=client-123&response_type=code",
      ),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain("form-action");
    expect(response.headers.get("set-cookie")).toContain(
      "__Host-oauth-consent",
    );

    const html = await response.text();
    expect(html).not.toContain("<script>alert");
    expect(html).toContain(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
    );
    expect(html).toContain("local loopback address");
    expect(html).toContain('value="consent-handle-abc"');
    expect(html.indexOf('value="approve"')).toBeGreaterThan(-1);
    expect(html.indexOf('value="deny"')).toBeGreaterThan(-1);
    expect(html.indexOf('value="approve"')).toBeLessThan(
      html.indexOf('value="deny"'),
    );
  });

  it("rejects wrong passphrase with 401 without burning consent handle or calling completeAuthorization", async () => {
    const { env, mocks } = createMockEnv();
    await startConsentSession(env);
    const form = new FormData();
    form.set("handle", "consent-handle-abc");
    form.set("decision", "approve");
    form.set("passphrase", "wrong-passphrase");

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(401);
    const retryCsp = response.headers.get("content-security-policy") ?? "";
    expect(retryCsp).toContain("base-uri 'none'");
    expect(retryCsp).not.toContain("form-action");
    const html = await response.text();
    expect(html).toContain("Invalid passphrase");
    expect(html).toContain('value="consent-handle-abc"');
    expect(html.indexOf('value="approve"')).toBeGreaterThan(-1);
    expect(html.indexOf('value="approve"')).toBeLessThan(
      html.indexOf('value="deny"'),
    );
    expect(mocks.approveConsent).not.toHaveBeenCalled();
    expect(mocks.completeAuthorization).not.toHaveBeenCalled();
  });

  it("rejects fabricated handles even with a consent cookie and valid passphrase without writing to KV", async () => {
    const { env, mocks, kvStore } = createMockEnv();
    const form = new FormData();
    form.set("handle", "fabricated-handle-not-from-get");
    form.set("decision", "approve");
    form.set("passphrase", env.MCP_AUTH_PASSPHRASE);

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(kvStore.size).toBe(0);
    expect(mocks.approveConsent).not.toHaveBeenCalled();
    expect(mocks.completeAuthorization).not.toHaveBeenCalled();
  });

  it("rejects POST /authorize without a consent binding cookie without writing to KV", async () => {
    const { env, mocks, kvStore } = createMockEnv();
    const form = new FormData();
    form.set("handle", "forged-handle");
    form.set("decision", "approve");
    form.set("passphrase", "guess");

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(kvStore.size).toBe(0);
    expect(mocks.approveConsent).not.toHaveBeenCalled();
  });

  it("redirects with access_denied when owner clicks Deny", async () => {
    const { env, mocks } = createMockEnv();
    const form = new FormData();
    form.set("handle", "consent-handle-abc");
    form.set("decision", "deny");

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=access_denied");
    expect(mocks.denyConsent).toHaveBeenCalledTimes(1);
    expect(mocks.completeAuthorization).not.toHaveBeenCalled();
  });

  it("approves consent and completes authorization when passphrase matches", async () => {
    const { env, mocks } = createMockEnv();
    await startConsentSession(env);
    const form = new FormData();
    form.set("handle", "consent-handle-abc");
    form.set("decision", "approve");
    form.set("passphrase", env.MCP_AUTH_PASSPHRASE);

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://claude.ai/api/mcp/auth_callback?code=authcode999&state=state-xyz",
    );
    expect(mocks.approveConsent).toHaveBeenCalledTimes(1);
    expect(mocks.completeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner",
        scope: ["discogs:read", "discogs:write"],
        props: { authorized: true, label: "Discogs Owner" },
      }),
    );
  });

  it("blocks cross-origin POST /authorize submissions with 403", async () => {
    const { env, mocks } = createMockEnv();
    const form = new FormData();
    form.set("handle", "consent-handle-abc");
    form.set("decision", "approve");
    form.set("passphrase", env.MCP_AUTH_PASSPHRASE);

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: {
          Origin: "https://evil.example.com",
          Cookie: CONSENT_COOKIE,
        },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(403);
    expect(mocks.approveConsent).not.toHaveBeenCalled();

    // Sandboxed cross-site iframe sends Origin: null + Sec-Fetch-Site: cross-site
    const sandboxed = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: {
          Origin: "null",
          "Sec-Fetch-Site": "cross-site",
          Cookie: CONSENT_COOKIE,
        },
        body: form,
      }),
      env,
    );
    expect(sandboxed.status).toBe(403);

    // Cross-site POST with omitted Origin is also rejected
    const crossSiteNoOrigin = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: {
          "Sec-Fetch-Site": "cross-site",
          Cookie: CONSENT_COOKIE,
        },
        body: form,
      }),
      env,
    );
    expect(crossSiteNoOrigin.status).toBe(403);

    // Opaque Origin: null without Sec-Fetch-Site: same-origin is still rejected
    const opaqueNoFetchSite = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: {
          Origin: "null",
          Cookie: CONSENT_COOKIE,
        },
        body: form,
      }),
      env,
    );
    expect(opaqueNoFetchSite.status).toBe(403);

    // Valid same-origin Origin header is allowed
    await startConsentSession(env);
    const sameOriginValid = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: {
          Origin: "https://groovectl-mcp.example.com",
          "Sec-Fetch-Site": "same-origin",
          Cookie: CONSENT_COOKIE,
        },
        body: form,
      }),
      env,
    );
    expect(sameOriginValid.status).toBe(302);

    // Privacy-stripped Origin: null on verified same-origin submission is allowed
    await startConsentSession(env);
    const sameOriginNull = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: {
          Origin: "null",
          "Sec-Fetch-Site": "same-origin",
          Cookie: CONSENT_COOKIE,
        },
        body: form,
      }),
      env,
    );
    expect(sameOriginNull.status).toBe(302);
  });

  it("revokes the consent handle after 5 invalid passphrase attempts", async () => {
    const { env, mocks } = createMockEnv();
    await startConsentSession(env);

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const form = new FormData();
      form.set("handle", "consent-handle-abc");
      form.set("decision", "approve");
      form.set("passphrase", `wrong-${String(attempt)}`);

      const response = await handleConsentRequest(
        new Request("https://groovectl-mcp.example.com/authorize", {
          method: "POST",
          headers: { Cookie: CONSENT_COOKIE },
          body: form,
        }),
        env,
      );
      expect(response.status).toBe(401);
      expect(mocks.denyConsent).not.toHaveBeenCalled();
    }

    const finalForm = new FormData();
    finalForm.set("handle", "consent-handle-abc");
    finalForm.set("decision", "approve");
    finalForm.set("passphrase", "wrong-5");

    const locked = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: finalForm,
      }),
      env,
    );
    expect(locked.status).toBe(302);
    expect(locked.headers.get("location")).toContain("error=access_denied");
    expect(mocks.denyConsent).toHaveBeenCalledTimes(1);
  });

  it("assigns default scopes when the OAuth client omits scope or sends only unsupported scopes", async () => {
    const { env, mocks } = createMockEnv([]);
    await startConsentSession(env);
    const form = new FormData();
    form.set("handle", "consent-handle-abc");
    form.set("decision", "approve");
    form.set("passphrase", env.MCP_AUTH_PASSPHRASE);

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(302);
    expect(mocks.completeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: ["discogs:read", "discogs:write"],
      }),
    );

    // Unknown scopes like offline_access alongside discogs:read keep only supported Discogs scopes
    const narrow = createMockEnv(["discogs:read", "offline_access"]);
    await startConsentSession(narrow.env);
    const narrowForm = new FormData();
    narrowForm.set("handle", "consent-handle-abc");
    narrowForm.set("decision", "approve");
    narrowForm.set("passphrase", narrow.env.MCP_AUTH_PASSPHRASE);

    const narrowResponse = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: narrowForm,
      }),
      narrow.env,
    );
    expect(narrowResponse.status).toBe(302);
    expect(narrow.mocks.completeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: ["discogs:read"],
      }),
    );
  });

  it("rate-limits cross-session passphrase brute force with HTTP 429", async () => {
    const { env, kvStore } = createMockEnv();
    await startConsentSession(env);
    kvStore.set("consent-global-fail", "15");

    const form = new FormData();
    form.set("handle", "consent-handle-abc");
    form.set("decision", "approve");
    form.set("passphrase", env.MCP_AUTH_PASSPHRASE);

    const response = await handleConsentRequest(
      new Request("https://groovectl-mcp.example.com/authorize", {
        method: "POST",
        headers: { Cookie: CONSENT_COOKIE },
        body: form,
      }),
      env,
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("600");
  });
});
