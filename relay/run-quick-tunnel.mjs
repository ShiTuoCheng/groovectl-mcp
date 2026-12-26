import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createRelayServer,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_UPSTREAM_ORIGIN,
  MIN_SECRET_LENGTH,
} from "./discogs-relay.mjs";

const TRYCLOUDFLARE_URL_PATTERN =
  /https:\/\/([a-z0-9-]+)\.trycloudflare\.com/gi;
const REGISTERED_CONNECTION_PATTERN = /Registered tunnel connection/i;
const DEFAULT_DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DEFAULT_DOH_MAX_ATTEMPTS = 20;
const DEFAULT_DOH_DELAY_MS = 1_000;
const DEFAULT_HEALTH_MAX_ATTEMPTS = 30;
const DEFAULT_HEALTH_DELAY_MS = 1_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_TUNNEL_URL_TIMEOUT_MS = 60_000;
const REGISTERED_FALLBACK_DELAY_MS = 5_000;
const MAX_CAPTURED_OUTPUT_BYTES = 8 * 1024;

/**
 * Extracts a Cloudflare Quick Tunnel URL (`https://<subdomain>.trycloudflare.com`)
 * from `cloudflared` output while ignoring `api.trycloudflare.com`.
 */
export function extractQuickTunnelUrl(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  for (const match of text.matchAll(TRYCLOUDFLARE_URL_PATTERN)) {
    const subdomain = (match[1] ?? "").toLowerCase();
    if (subdomain.length > 0 && subdomain !== "api") {
      return `https://${subdomain}.trycloudflare.com`;
    }
  }
  return null;
}

/**
 * Redacts sensitive values before logging child-process error output.
 */
export function redactValue(text, secrets) {
  let output = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      output = output.replaceAll(secret, "[REDACTED]");
    }
  }
  return output;
}

/**
 * Returns the default path for storing the auto-generated relay secret.
 */
export function getDefaultSecretFilePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".config", "groovectl-relay", "proxy.secret");
}

/**
 * Loads `DISCOGS_PROXY_SECRET` from env or `secretFilePath`.
 * When the secret file does not exist, creates its parent directory (`0700`)
 * and writes a fresh 32-byte random hex secret (`0600`). Never logs the secret.
 */
export function loadOrCreateProxySecret(options = {}) {
  const envSecret = options.envSecret;
  if (typeof envSecret === "string" && envSecret.trim().length > 0) {
    const trimmed = envSecret.trim();
    if (trimmed.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `DISCOGS_PROXY_SECRET must be at least ${String(MIN_SECRET_LENGTH)} characters long.`,
      );
    }
    return trimmed;
  }

  const secretFilePath =
    typeof options.secretFilePath === "string" &&
    options.secretFilePath.trim().length > 0
      ? options.secretFilePath.trim()
      : getDefaultSecretFilePath();

  const readExisting = () => {
    const existing = fs.readFileSync(secretFilePath, "utf8").trim();
    if (existing.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `Secret in ${secretFilePath} must be at least ${String(MIN_SECRET_LENGTH)} characters long.`,
      );
    }
    return existing;
  };

  try {
    return readExisting();
  } catch (error) {
    if (!(error instanceof Error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  const secretDir = path.dirname(secretFilePath);
  fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });
  const generated = randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(secretFilePath, `${generated}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    return generated;
  } catch (error) {
    if (error instanceof Error && error.code === "EEXIST") {
      return readExisting();
    }
    throw error;
  }
}

/**
 * Resolves the wrangler config path: explicit `configuredPath`, else
 * `wrangler.local.jsonc` if present in `repoRoot`, else `wrangler.jsonc`.
 */
export function resolveWranglerConfig(options = {}) {
  const repoRoot = options.repoRoot ?? process.cwd();
  const configured = options.configuredPath;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim();
  }
  const localConfig = path.join(repoRoot, "wrangler.local.jsonc");
  return fs.existsSync(localConfig) ? "wrangler.local.jsonc" : "wrangler.jsonc";
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits for Cloudflare's authoritative DNS (via DNS-over-HTTPS) to publish an
 * A record for `hostname` BEFORE querying local system DNS, preventing macOS /
 * router resolvers from caching a 60s negative NXDOMAIN response.
 * Fails open if DoH itself is unreachable.
 */
export async function waitForTunnelDnsViaDoh(hostname, options = {}) {
  const maxAttempts = options.maxAttempts ?? DEFAULT_DOH_MAX_ATTEMPTS;
  const delayMs = options.delayMs ?? DEFAULT_DOH_DELAY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const dohEndpoint = options.dohEndpoint ?? DEFAULT_DOH_ENDPOINT;
  const isAborted = options.isAborted ?? (() => false);

  const queryUrl = `${dohEndpoint}?name=${encodeURIComponent(hostname)}&type=A`;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isAborted()) {
      throw new Error("DNS wait aborted because supervisor is stopping.");
    }
    try {
      const response = await fetchImpl(queryUrl, {
        method: "GET",
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return false;
      }
      const data = await response.json();
      if (
        data &&
        data.Status === 0 &&
        Array.isArray(data.Answer) &&
        data.Answer.some((record) => typeof record?.data === "string")
      ) {
        return true;
      }
    } catch {
      // Fail open if DoH is blocked or offline on the local network.
      return false;
    }

    if (attempt < maxAttempts) {
      await sleepImpl(delayMs);
    }
  }
  return false;
}

function formatFetchError(error) {
  if (!(error instanceof Error)) return String(error);
  const causeCode =
    error.cause && typeof error.cause === "object" && "code" in error.cause
      ? String(error.cause.code)
      : undefined;
  return causeCode ? `${error.message} (${causeCode})` : error.message;
}

/**
 * Polls `<tunnelUrl>/healthz` until it responds HTTP 200.
 */
export async function waitForTunnelHealth(tunnelUrl, options = {}) {
  const maxAttempts = options.maxAttempts ?? DEFAULT_HEALTH_MAX_ATTEMPTS;
  const delayMs = options.delayMs ?? DEFAULT_HEALTH_DELAY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const isAborted = options.isAborted ?? (() => false);
  const useDohPreflight =
    options.useDohPreflight ?? options.fetchImpl === undefined;

  if (useDohPreflight) {
    const { hostname } = new URL(tunnelUrl);
    await waitForTunnelDnsViaDoh(hostname, {
      fetchImpl,
      sleepImpl,
      timeoutMs,
      isAborted,
      ...(options.dohEndpoint === undefined
        ? {}
        : { dohEndpoint: options.dohEndpoint }),
    });
  }

  const healthUrl = `${tunnelUrl.replace(/\/+$/u, "")}/healthz`;
  let lastReason = "no response";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isAborted()) {
      throw new Error("Health check aborted because supervisor is stopping.");
    }
    try {
      const response = await fetchImpl(healthUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 200) {
        return attempt;
      }
      lastReason = `HTTP ${String(response.status)}`;
    } catch (error) {
      lastReason = formatFetchError(error);
    }

    if (attempt < maxAttempts) {
      await sleepImpl(delayMs);
    }
  }

  throw new Error(
    `Tunnel health check failed after ${String(maxAttempts)} attempts (${healthUrl}): ${lastReason}`,
  );
}

function appendCapped(current, chunk) {
  if (current.length >= MAX_CAPTURED_OUTPUT_BYTES) return current;
  return (current + chunk).slice(0, MAX_CAPTURED_OUTPUT_BYTES);
}

function syncWorkerSecret(options) {
  const {
    wranglerBin,
    wranglerConfig,
    repoRoot,
    name,
    value,
    secretsToRedact,
  } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(
      wranglerBin,
      ["secret", "put", name, "-c", wranglerConfig],
      {
        cwd: repoRoot,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let output = "";
    child.stdout?.on("data", (chunk) => {
      output = appendCapped(output, chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk) => {
      output = appendCapped(output, chunk.toString("utf8"));
    });

    child.on("error", (error) => {
      reject(
        new Error(
          `Failed to spawn wrangler for ${name}: ${redactValue(error.message, secretsToRedact)}`,
        ),
      );
    });

    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = redactValue(output.trim(), secretsToRedact);
      reject(
        new Error(
          `wrangler secret put ${name} failed (code=${String(code)}, signal=${String(signal)})${detail.length > 0 ? `: ${detail}` : ""}`,
        ),
      );
    });

    child.stdin?.on("error", () => {
      // Handled via child close/error events.
    });
    child.stdin?.end(value, "utf8");
  });
}

function waitForQuickTunnelUrl(cloudflared, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let foundUrl = null;
    let registeredConnection = false;
    let fallbackTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      cloudflared.stdout?.off("data", onData);
      cloudflared.stderr?.off("data", onData);
      cloudflared.off("error", onError);
      cloudflared.off("exit", onExit);
    };

    const finish = (err, url) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(url);
    };

    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      if (foundUrl === null) {
        const candidate = extractQuickTunnelUrl(text);
        if (candidate !== null) {
          foundUrl = candidate;
          if (registeredConnection) {
            finish(null, foundUrl);
            return;
          }
          // Wait briefly for "Registered tunnel connection" before probing DNS/healthz.
          fallbackTimer = setTimeout(() => {
            if (foundUrl !== null) finish(null, foundUrl);
          }, REGISTERED_FALLBACK_DELAY_MS);
        }
      }
      if (REGISTERED_CONNECTION_PATTERN.test(text)) {
        registeredConnection = true;
        if (foundUrl !== null) {
          finish(null, foundUrl);
        }
      }
    };

    const onError = (error) => {
      finish(new Error(`Failed to spawn cloudflared: ${error.message}`));
    };

    const onExit = (code, signal) => {
      finish(
        new Error(
          `cloudflared exited before publishing a quick tunnel URL (code=${String(code)}, signal=${String(signal)})`,
        ),
      );
    };

    const timer = setTimeout(() => {
      finish(
        new Error(
          `Timed out after ${String(timeoutMs)}ms waiting for cloudflared quick tunnel URL.`,
        ),
      );
    }, timeoutMs);

    cloudflared.stdout?.on("data", onData);
    cloudflared.stderr?.on("data", onData);
    cloudflared.on("error", onError);
    cloudflared.on("exit", onExit);
  });
}

async function runSupervisor() {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const portRaw = process.env.PORT?.trim() || String(DEFAULT_PORT);
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `Invalid PORT value: ${portRaw}. Expected integer 1..65535.`,
    );
  }

  const secret = loadOrCreateProxySecret({
    envSecret: process.env.DISCOGS_PROXY_SECRET,
    secretFilePath: process.env.RELAY_SECRET_FILE,
  });

  const server = createRelayServer({
    secret,
    upstreamOrigin: DEFAULT_UPSTREAM_ORIGIN,
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const localOrigin = `http://${host}:${String(port)}`;
  console.log(
    `[groovectl-quick-tunnel] relay listening on ${localOrigin} -> ${DEFAULT_UPSTREAM_ORIGIN}`,
  );

  const cloudflaredBin = process.env.CLOUDFLARED_BIN?.trim() || "cloudflared";
  const cloudflared = spawn(
    cloudflaredBin,
    ["tunnel", "--no-autoupdate", "--url", localOrigin],
    {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let shuttingDown = false;
  let cloudflaredExited = false;

  const stopResources = (exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;

    const childDone = new Promise((resolve) => {
      if (cloudflaredExited || cloudflared.exitCode !== null) {
        resolve();
        return;
      }
      cloudflared.once("exit", () => resolve());
      try {
        cloudflared.kill("SIGTERM");
      } catch {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        if (!cloudflaredExited && cloudflared.exitCode === null) {
          try {
            cloudflared.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        resolve();
      }, 5_000);
      killTimer.unref?.();
    });

    const serverDone = new Promise((resolve) => {
      server.closeIdleConnections?.();
      server.close(() => resolve());
    });

    void Promise.all([childDone, serverDone]).finally(() => {
      process.exit(exitCode);
    });
  };

  process.on("SIGTERM", () => {
    console.log("[groovectl-quick-tunnel] received SIGTERM, shutting down...");
    stopResources(0);
  });
  process.on("SIGINT", () => {
    console.log("[groovectl-quick-tunnel] received SIGINT, shutting down...");
    stopResources(0);
  });

  cloudflared.on("exit", (code, signal) => {
    cloudflaredExited = true;
    if (!shuttingDown) {
      console.error(
        `[groovectl-quick-tunnel] cloudflared exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`,
      );
      stopResources(1);
    }
  });

  try {
    const tunnelUrl = await waitForQuickTunnelUrl(
      cloudflared,
      DEFAULT_TUNNEL_URL_TIMEOUT_MS,
    );
    // Keep child stdout/stderr draining so macOS pipe buffers never fill and block cloudflared.
    cloudflared.stdout?.resume();
    cloudflared.stderr?.resume();
    console.log(`[groovectl-quick-tunnel] quick tunnel ready: ${tunnelUrl}`);

    const attempts = await waitForTunnelHealth(tunnelUrl, {
      maxAttempts: DEFAULT_HEALTH_MAX_ATTEMPTS,
      delayMs: DEFAULT_HEALTH_DELAY_MS,
      timeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
      isAborted: () => shuttingDown || cloudflaredExited,
    });
    console.log(
      `[groovectl-quick-tunnel] verified ${tunnelUrl}/healthz HTTP 200 (attempt ${String(attempts)})`,
    );

    const wranglerBin = path.join(repoRoot, "node_modules", ".bin", "wrangler");
    const wranglerConfig = resolveWranglerConfig({
      repoRoot,
      configuredPath: process.env.WRANGLER_CONFIG,
    });
    const secretsToRedact = [secret];

    await syncWorkerSecret({
      wranglerBin,
      wranglerConfig,
      repoRoot,
      name: "DISCOGS_PROXY_SECRET",
      value: secret,
      secretsToRedact,
    });
    console.log(
      `[groovectl-quick-tunnel] synced Worker secret DISCOGS_PROXY_SECRET (${wranglerConfig})`,
    );

    await syncWorkerSecret({
      wranglerBin,
      wranglerConfig,
      repoRoot,
      name: "DISCOGS_API_BASE_URL",
      value: tunnelUrl,
      secretsToRedact,
    });
    console.log(
      `[groovectl-quick-tunnel] synced Worker secret DISCOGS_API_BASE_URL -> ${tunnelUrl} (${wranglerConfig})`,
    );
  } catch (error) {
    if (!shuttingDown) {
      const message =
        error instanceof Error ? error.message : "Unexpected supervisor error";
      console.error(
        `[groovectl-quick-tunnel] startup/sync failed: ${redactValue(message, [secret])}`,
      );
      stopResources(1);
    }
  }
}

function isMainModule() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) {
    return false;
  }
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  void runSupervisor().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[groovectl-quick-tunnel] fatal: ${message}`);
    process.exit(1);
  });
}
