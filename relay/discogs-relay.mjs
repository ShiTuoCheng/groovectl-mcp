import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_UPSTREAM_ORIGIN = "https://api.discogs.com";
export const PROXY_SECRET_HEADER = "x-groovectl-proxy-secret";
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8788;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const MIN_SECRET_LENGTH = 16;

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "HEAD"]);
const FORWARDED_REQUEST_HEADERS = [
  "authorization",
  "user-agent",
  "accept",
  "content-type",
];
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "x-discogs-ratelimit",
  "x-discogs-ratelimit-used",
  "x-discogs-ratelimit-remaining",
  "retry-after",
];

/**
 * Constant-time secret check using SHA-256 digests so neither content nor length leaks.
 */
export function verifySecretConstantTime(provided, expected) {
  if (
    typeof provided !== "string" ||
    typeof expected !== "string" ||
    provided.length === 0 ||
    expected.length === 0
  ) {
    return false;
  }
  const providedDigest = createHash("sha256").update(provided).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Resolves an incoming request path strictly against `allowedOrigin`, rejecting
 * protocol-relative URLs, backslashes, control characters, and cross-origin targets.
 */
export function resolveUpstreamUrl(
  rawUrl,
  allowedOrigin = DEFAULT_UPSTREAM_ORIGIN,
) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) return null;
  if (rawUrl.includes("\\")) return null;
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }

  let base;
  let resolved;
  try {
    base = new URL(allowedOrigin);
    resolved = new URL(rawUrl, base.origin);
  } catch {
    return null;
  }

  if (
    resolved.origin !== base.origin ||
    resolved.protocol !== base.protocol ||
    resolved.username !== "" ||
    resolved.password !== ""
  ) {
    return null;
  }
  return resolved;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request payload exceeds maximum allowed size.");
    this.name = "PayloadTooLargeError";
  }
}

async function readBodyBounded(req, maxBodyBytes) {
  const declared = req.headers["content-length"];
  if (typeof declared === "string") {
    const declaredLength = Number.parseInt(declared, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      throw new PayloadTooLargeError();
    }
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBodyBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks, totalBytes);
}

function buildOutboundHeaders(incomingHeaders) {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incomingHeaders[name];
    if (typeof value === "string" && value.length > 0) {
      headers.set(name, value);
    } else if (Array.isArray(value) && value.length > 0) {
      headers.set(name, value.join(", "));
    }
  }
  return headers;
}

/**
 * Creates a Node `http.RequestListener` that authenticates requests with
 * `X-Groovectl-Proxy-Secret` and forwards them strictly to Discogs API.
 */
export function createRelayHandler(options) {
  const secret = options?.secret;
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `DISCOGS_PROXY_SECRET must be a string of at least ${String(MIN_SECRET_LENGTH)} characters.`,
    );
  }

  const upstreamOrigin = options?.upstreamOrigin ?? DEFAULT_UPSTREAM_ORIGIN;
  const parsedAllowed = new URL(upstreamOrigin);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const logger = options?.logger ?? ((line) => console.log(line));

  return async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "";

    if (
      method === "GET" &&
      (rawUrl === "/healthz" || rawUrl.startsWith("/healthz?"))
    ) {
      const checkUrl = resolveUpstreamUrl(rawUrl, parsedAllowed.origin);
      if (checkUrl !== null && checkUrl.pathname === "/healthz") {
        sendJson(res, 200, {
          status: "ok",
          service: "groovectl-discogs-relay",
        });
        return;
      }
    }

    const providedSecret = req.headers[PROXY_SECRET_HEADER];
    if (
      typeof providedSecret !== "string" ||
      !verifySecretConstantTime(providedSecret, secret)
    ) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (!ALLOWED_METHODS.has(method)) {
      sendJson(
        res,
        405,
        { error: "method_not_allowed" },
        { Allow: "GET, POST, PUT, DELETE, HEAD" },
      );
      return;
    }

    const targetUrl = resolveUpstreamUrl(rawUrl, parsedAllowed.origin);
    if (targetUrl === null) {
      sendJson(res, 400, { error: "invalid_path" });
      return;
    }

    let body;
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = await readBodyBounded(req, maxBodyBytes);
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: "payload_too_large" });
          return;
        }
        sendJson(res, 400, { error: "invalid_request_body" });
        return;
      }
    }

    const outboundHeaders = buildOutboundHeaders(req.headers);
    const startedAt = Date.now();
    try {
      const upstreamRes = await fetchImpl(targetUrl, {
        method,
        headers: outboundHeaders,
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

      const outHeaders = { "Cache-Control": "no-store" };
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstreamRes.headers.get(name);
        if (value !== null) {
          outHeaders[name] = value;
        }
      }

      const responseBody =
        method === "HEAD" || upstreamRes.status === 204
          ? undefined
          : Buffer.from(await upstreamRes.arrayBuffer());
      if (method === "HEAD" || upstreamRes.status === 204) {
        await upstreamRes.body?.cancel().catch(() => undefined);
      }

      const durationMs = Date.now() - startedAt;
      const remaining =
        upstreamRes.headers.get("x-discogs-ratelimit-remaining") ?? "-";
      logger(
        `[${method} ${targetUrl.pathname} -> ${String(upstreamRes.status)} (${String(durationMs)}ms) remaining=${remaining}]`,
      );

      res.writeHead(upstreamRes.status, outHeaders);
      res.end(responseBody);
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const isTimeout =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      const status = isTimeout ? 504 : 502;
      const reason = error instanceof Error ? error.name : "UpstreamError";
      logger(
        `[${method} ${targetUrl.pathname} -> ${String(status)} (${String(durationMs)}ms) remaining=- error=${reason}]`,
      );
      if (!res.headersSent) {
        sendJson(res, status, {
          error: isTimeout ? "upstream_timeout" : "upstream_error",
        });
      } else {
        res.end();
      }
    }
  };
}

/**
 * Creates an HTTP server bound to `createRelayHandler(options)`.
 */
export function createRelayServer(options) {
  const handler = createRelayHandler(options);
  return createServer((req, res) => {
    void handler(req, res);
  });
}

function isMainModule() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) {
    return false;
  }
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const secret = process.env.DISCOGS_PROXY_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    console.error(
      `[groovectl-discogs-relay] DISCOGS_PROXY_SECRET must be set and at least ${String(MIN_SECRET_LENGTH)} characters long.`,
    );
    process.exit(1);
  }

  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const portRaw = process.env.PORT?.trim() || String(DEFAULT_PORT);
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    console.error(
      `[groovectl-discogs-relay] Invalid PORT value: ${portRaw}. Expected integer 1..65535.`,
    );
    process.exit(1);
  }

  const handler = createRelayHandler({
    secret,
    upstreamOrigin: DEFAULT_UPSTREAM_ORIGIN,
  });
  const server = createServer((req, res) => {
    void handler(req, res);
  });

  server.listen(port, host, () => {
    console.log(
      `[groovectl-discogs-relay] listening on http://${host}:${String(port)} -> ${DEFAULT_UPSTREAM_ORIGIN}`,
    );
  });
}
