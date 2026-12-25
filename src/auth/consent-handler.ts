import type {
  AuthorizationError,
  CimdFetchError,
  ConsentDescription,
} from "@cloudflare/workers-oauth-provider";

import type { AuthProps, Env } from "../env.js";
import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../mcp/server.js";

function isAuthorizationError(error: unknown): error is AuthorizationError {
  return (
    error instanceof Error &&
    error.name === "AuthorizationError" &&
    typeof (error as { description?: unknown }).description === "string"
  );
}

function isCimdFetchError(error: unknown): error is CimdFetchError {
  return (
    error instanceof Error &&
    (error.name === "CimdFetchError" ||
      (error as { reason?: unknown }).reason === "metadata_resolution_failed")
  );
}

const DEFAULT_GRANTED_SCOPES = ["discogs:read", "discogs:write"] as const;
const SUPPORTED_SCOPES = new Set<string>(DEFAULT_GRANTED_SCOPES);
const CONSENT_COOKIE_PREFIX = "__Host-oauth-consent-";
const MAX_PASSPHRASE_ATTEMPTS = 5;
const MAX_GLOBAL_PASSPHRASE_FAILURES = 15;
const CONSENT_TTL_SECONDS = 600;
const GLOBAL_FAILURE_KEY = "consent-global-fail";

function hasConsentBindingCookie(request: Request): boolean {
  const cookieHeader = request.headers.get("Cookie");
  if (cookieHeader === null) return false;
  return cookieHeader
    .split(";")
    .some((part) => part.trim().startsWith(CONSENT_COOKIE_PREFIX));
}

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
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

/**
 * Constant-time string comparison using SHA-256 digests so timing leaks
 * neither secret contents nor secret length. Prefers Cloudflare Workers'
 * native `crypto.subtle.timingSafeEqual` when available.
 */
export async function verifyPassphraseConstantTime(
  provided: string,
  expected: string,
): Promise<boolean> {
  if (expected.length === 0) return false;
  const encoder = new TextEncoder();
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedDigest, expectedDigest);
  }
  const a = new Uint8Array(providedDigest);
  const b = new Uint8Array(expectedDigest);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function htmlResponse(
  html: string,
  status = 200,
  extraHeaders?: Headers,
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(html, { status, headers });
}

function renderShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f1115;
      color: #eef1f6;
      line-height: 1.5;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: #171a21;
      border: 1px solid #2b3140;
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
    }
    h1 { margin: 0 0 8px; font-size: 1.35rem; }
    p { margin: 0 0 14px; color: #b7c0d1; font-size: 0.94rem; }
    .meta {
      background: #101319;
      border: 1px solid #252b38;
      border-radius: 10px;
      padding: 14px 16px;
      margin: 16px 0;
      font-size: 0.9rem;
    }
    .meta dt { color: #8c96ab; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; margin-top: 10px; }
    .meta dt:first-child { margin-top: 0; }
    .meta dd { margin: 2px 0 0; word-break: break-all; color: #eef1f6; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.76rem;
      font-weight: 600;
      background: #1f3327;
      color: #7ee2a8;
      margin-right: 6px;
    }
    .warn {
      background: #332613;
      border: 1px solid #6b4e1e;
      color: #ffd58a;
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 0.88rem;
      margin: 14px 0;
    }
    .err {
      background: #35191d;
      border: 1px solid #7d2c36;
      color: #ffb0b8;
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 0.88rem;
      margin: 14px 0;
    }
    label { display: block; font-size: 0.88rem; font-weight: 600; margin-bottom: 6px; }
    input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #353d50;
      background: #0f1115;
      color: #eef1f6;
      font-size: 0.96rem;
      margin-bottom: 16px;
    }
    .actions { display: flex; flex-direction: row-reverse; gap: 10px; }
    button {
      flex: 1;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid transparent;
      font-size: 0.94rem;
      font-weight: 600;
      cursor: pointer;
    }
    .primary { background: #3b82f6; color: #ffffff; }
    .secondary { background: transparent; border-color: #3a4254; color: #d0d7e5; }
    code {
      background: #0f1115;
      border: 1px solid #262c3a;
      border-radius: 5px;
      padding: 1px 6px;
      font-size: 0.85em;
    }
    .scopes { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
    .scope { background: #1e2636; color: #c7d6f5; border-radius: 6px; padding: 2px 8px; font-size: 0.8rem; }
  </style>
</head>
<body>
  <main class="card">
    ${body}
  </main>
</body>
</html>`;
}

function renderLandingPage(origin: string): string {
  const mcpUrl = `${origin}/mcp`;

  return renderShell(
    `${MCP_SERVER_NAME} — Personal Discogs MCP Server`,
    `<h1>${escapeHtml(MCP_SERVER_NAME)}</h1>
    <p>Personal Remote MCP server for Discogs (Streamable HTTP + OAuth 2.1), powered by <code>groovectl/core</code>.</p>
    <dl class="meta">
      <dt>Version</dt>
      <dd>${escapeHtml(MCP_SERVER_VERSION)}</dd>
      <dt>MCP Endpoint</dt>
      <dd><code>${escapeHtml(mcpUrl)}</code></dd>
      <dt>OAuth Protected Resource Metadata</dt>
      <dd><code>${escapeHtml(origin)}/.well-known/oauth-protected-resource/mcp</code></dd>
    </dl>
    <p>Connect <code>${escapeHtml(mcpUrl)}</code> as a Remote MCP Server in Gemini, Claude, ChatGPT, or any MCP client supporting Streamable HTTP + OAuth 2.1.</p>`,
  );
}

function renderConsentPage(
  description: ConsentDescription,
  handle: string,
): string {
  const clientIdentity = description.clientDomain
    ? `${escapeHtml(description.clientName)} <span class="badge">Verified domain: ${escapeHtml(description.clientDomain)}</span>`
    : `${escapeHtml(description.clientName)} <span class="scope">Self-asserted name</span>`;

  const loopbackBanner = description.redirectIsLoopback
    ? `<div class="warn">This client redirects to a local loopback address (<code>${escapeHtml(description.redirectHost)}</code>). Any local process could be listening—approve only if you initiated this login on your own machine.</div>`
    : "";

  const scopesMarkup =
    description.scope.length > 0
      ? `<div class="scopes">${description.scope.map((s) => `<span class="scope">${escapeHtml(s)}</span>`).join("")}</div>`
      : `<span class="scope">default personal access</span>`;

  return renderShell(
    `Authorize ${description.clientName} — ${MCP_SERVER_NAME}`,
    `<h1>Authorize Discogs Access</h1>
    <p>An AI client is requesting OAuth 2.1 access to your personal Discogs MCP server.</p>
    ${loopbackBanner}
    <dl class="meta">
      <dt>Client</dt>
      <dd>${clientIdentity}</dd>
      <dt>Client ID</dt>
      <dd><code>${escapeHtml(description.clientId)}</code></dd>
      <dt>Redirect Host</dt>
      <dd><code>${escapeHtml(description.redirectHost)}</code></dd>
      <dt>Requested Scopes</dt>
      <dd>${scopesMarkup}</dd>
    </dl>
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}" />
      <label for="passphrase">Personal Owner Passphrase</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus />
      <div class="actions">
        <button class="primary" type="submit" name="decision" value="approve">Approve</button>
        <button class="secondary" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      </div>
    </form>`,
  );
}

function renderPassphraseRetryPage(handle: string, message: string): string {
  return renderShell(
    `Verification Failed — ${MCP_SERVER_NAME}`,
    `<h1>Verification Failed</h1>
    <div class="err">${escapeHtml(message)}</div>
    <p>Re-enter your personal passphrase to complete authorization, or deny the request.</p>
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}" />
      <label for="passphrase">Personal Owner Passphrase</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus />
      <div class="actions">
        <button class="primary" type="submit" name="decision" value="approve">Approve</button>
        <button class="secondary" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      </div>
    </form>`,
  );
}

function renderErrorPage(title: string, message: string): string {
  return renderShell(
    `${title} — ${MCP_SERVER_NAME}`,
    `<h1>${escapeHtml(title)}</h1>
    <div class="err">${escapeHtml(message)}</div>
    <p>Return to your MCP client and start a new authorization flow if needed.</p>`,
  );
}

export async function handleConsentRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/") {
    return htmlResponse(renderLandingPage(url.origin), 200);
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return new Response(
      JSON.stringify({
        status: "ok",
        server: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }

  if (url.pathname === "/authorize") {
    if (request.method === "GET") {
      return await handleAuthorizeGet(request, env);
    }
    if (request.method === "POST") {
      return await handleAuthorizePost(request, env);
    }
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, POST", "Cache-Control": "no-store" },
    });
  }

  return new Response("Not Found", {
    status: 404,
    headers: { "Cache-Control": "no-store" },
  });
}

export const consentHandler: ExportedHandler<Env> = {
  fetch(request, env) {
    return handleConsentRequest(request, env);
  },
};

async function handleAuthorizeGet(
  request: Request,
  env: Env,
): Promise<Response> {
  try {
    const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    const [description, tx] = await Promise.all([
      env.OAUTH_PROVIDER.describeConsent(authRequest),
      env.OAUTH_PROVIDER.beginConsent(authRequest),
    ]);
    const attemptKey = `consent-attempts:${await sha256Hex(tx.handle)}`;
    await env.OAUTH_KV.put(attemptKey, "0", {
      expirationTtl: CONSENT_TTL_SECONDS,
    });
    return htmlResponse(
      renderConsentPage(description, tx.handle),
      200,
      tx.headers,
    );
  } catch (error: unknown) {
    if (isAuthorizationError(error)) {
      if (error.redirectTo !== undefined) {
        return Response.redirect(error.redirectTo, 302);
      }
      return htmlResponse(
        renderErrorPage("Invalid Authorization Request", error.description),
        400,
      );
    }
    if (isCimdFetchError(error)) {
      return htmlResponse(
        renderErrorPage(
          "Client Metadata Unavailable",
          "Could not resolve the client metadata document.",
        ),
        400,
      );
    }
    return htmlResponse(
      renderErrorPage(
        "Invalid Authorization Request",
        error instanceof Error
          ? error.message
          : "The authorization request could not be processed.",
      ),
      400,
    );
  }
}

async function handleAuthorizePost(
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  const originHeader = request.headers.get("Origin");
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  const isCrossSiteFetch = secFetchSite === "cross-site";
  const isSameOriginNullOrigin =
    originHeader === "null" && secFetchSite === "same-origin";
  if (
    isCrossSiteFetch ||
    (originHeader !== null &&
      originHeader !== url.origin &&
      !isSameOriginNullOrigin)
  ) {
    return htmlResponse(
      renderErrorPage(
        "Forbidden Origin",
        "Cross-origin form submission is not allowed.",
      ),
      403,
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return htmlResponse(
      renderErrorPage("Invalid Form Submission", "Expected form-encoded data."),
      400,
    );
  }

  const handleValue = formData.get("handle");
  const decisionValue = formData.get("decision");
  const passphraseValue = formData.get("passphrase");

  const handle = typeof handleValue === "string" ? handleValue.trim() : "";
  const decision = typeof decisionValue === "string" ? decisionValue : "";
  const passphrase = typeof passphraseValue === "string" ? passphraseValue : "";

  if (handle.length === 0 || !hasConsentBindingCookie(request)) {
    return htmlResponse(
      renderErrorPage(
        "Expired or Missing Session",
        "Missing or expired consent session. Please start authorization again from your MCP client.",
      ),
      400,
    );
  }

  const attemptKey = `consent-attempts:${await sha256Hex(handle)}`;

  try {
    if (decision === "deny") {
      await env.OAUTH_KV.delete(attemptKey).catch(() => undefined);
      const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle, {
        description: "The owner denied access.",
      });
      const headers = new Headers(denied.headers);
      headers.set("Location", denied.redirectTo);
      headers.set("Cache-Control", "no-store");
      return new Response(null, { status: 302, headers });
    }

    if (decision !== "approve") {
      return htmlResponse(
        renderErrorPage("Invalid Action", "Expected Approve or Deny."),
        400,
      );
    }

    // Verify that this consent handle was actually minted by GET /authorize
    // before checking the owner passphrase or writing to KV. This prevents
    // unauthenticated KV write pollution and 401-vs-400 passphrase oracles.
    const priorRaw = await env.OAUTH_KV.get(attemptKey);
    if (priorRaw === null) {
      return htmlResponse(
        renderErrorPage(
          "Expired or Missing Session",
          "Missing or expired consent session. Please start authorization again from your MCP client.",
        ),
        400,
      );
    }

    const globalRaw = await env.OAUTH_KV.get(GLOBAL_FAILURE_KEY);
    const globalCount = Number.parseInt(globalRaw ?? "0", 10);
    if (
      Number.isFinite(globalCount) &&
      globalCount >= MAX_GLOBAL_PASSPHRASE_FAILURES
    ) {
      return htmlResponse(
        renderErrorPage(
          "Too Many Failed Attempts",
          "Authorization is temporarily locked due to repeated invalid passphrase attempts. Please wait 10 minutes before trying again.",
        ),
        429,
        new Headers({ "Retry-After": String(CONSENT_TTL_SECONDS) }),
      );
    }

    const configuredPassphrase = env.MCP_AUTH_PASSPHRASE;
    if (
      typeof configuredPassphrase !== "string" ||
      configuredPassphrase.length === 0
    ) {
      return htmlResponse(
        renderErrorPage(
          "Server Not Configured",
          "MCP_AUTH_PASSPHRASE is not configured on this Worker. Set it with `wrangler secret put MCP_AUTH_PASSPHRASE`.",
        ),
        503,
      );
    }

    const valid = await verifyPassphraseConstantTime(
      passphrase,
      configuredPassphrase,
    );
    if (!valid) {
      const priorCount = Number.parseInt(priorRaw, 10);
      const nextCount = (Number.isFinite(priorCount) ? priorCount : 0) + 1;
      const nextGlobalCount =
        (Number.isFinite(globalCount) ? globalCount : 0) + 1;

      await env.OAUTH_KV.put(GLOBAL_FAILURE_KEY, String(nextGlobalCount), {
        expirationTtl: CONSENT_TTL_SECONDS,
      });

      if (nextCount >= MAX_PASSPHRASE_ATTEMPTS) {
        await env.OAUTH_KV.delete(attemptKey).catch(() => undefined);
        const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle, {
          description: "Too many invalid passphrase attempts.",
        });
        const headers = new Headers(denied.headers);
        headers.set("Location", denied.redirectTo);
        headers.set("Cache-Control", "no-store");
        return new Response(null, { status: 302, headers });
      }

      await env.OAUTH_KV.put(attemptKey, String(nextCount), {
        expirationTtl: CONSENT_TTL_SECONDS,
      });
      const remaining = MAX_PASSPHRASE_ATTEMPTS - nextCount;
      return htmlResponse(
        renderPassphraseRetryPage(
          handle,
          `Invalid passphrase (${String(remaining)} ${remaining === 1 ? "attempt" : "attempts"} remaining). Please try again.`,
        ),
        401,
      );
    }

    await Promise.all([
      env.OAUTH_KV.delete(attemptKey).catch(() => undefined),
      env.OAUTH_KV.delete(GLOBAL_FAILURE_KEY).catch(() => undefined),
    ]);
    const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
    const props: AuthProps = {
      authorized: true,
      label: "Discogs Owner",
    };
    const requestedSupported = approved.request.scope.filter((scope) =>
      SUPPORTED_SCOPES.has(scope),
    );
    const grantedScope =
      requestedSupported.length > 0
        ? [...new Set(requestedSupported)]
        : [...DEFAULT_GRANTED_SCOPES];

    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: { label: "Discogs Owner" },
      scope: grantedScope,
      props,
    });

    const headers = new Headers(approved.headers);
    headers.set("Location", redirectTo);
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 302, headers });
  } catch (error: unknown) {
    if (isAuthorizationError(error)) {
      if (error.redirectTo !== undefined) {
        return Response.redirect(error.redirectTo, 302);
      }
      return htmlResponse(
        renderErrorPage("Authorization Error", error.description),
        400,
      );
    }
    return htmlResponse(
      renderErrorPage(
        "Authorization Failed",
        "The consent session expired or could not be verified. Please retry from your MCP client.",
      ),
      400,
    );
  }
}
