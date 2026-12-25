import type { IncomingMessage, Server, ServerResponse } from "node:http";

export declare const DEFAULT_UPSTREAM_ORIGIN: string;
export declare const PROXY_SECRET_HEADER: string;
export declare const DEFAULT_HOST: string;
export declare const DEFAULT_PORT: number;
export declare const DEFAULT_TIMEOUT_MS: number;
export declare const DEFAULT_MAX_BODY_BYTES: number;
export declare const MIN_SECRET_LENGTH: number;

export interface RelayHandlerOptions {
  secret: string;
  upstreamOrigin?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
  logger?: (line: string) => void;
}

export declare function verifySecretConstantTime(
  provided: unknown,
  expected: unknown,
): boolean;

export declare function resolveUpstreamUrl(
  rawUrl: unknown,
  allowedOrigin?: string,
): URL | null;

export declare function createRelayHandler(
  options: RelayHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export declare function createRelayServer(options: RelayHandlerOptions): Server;
