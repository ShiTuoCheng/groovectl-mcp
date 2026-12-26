export declare function extractQuickTunnelUrl(text: unknown): string | null;

export declare function redactValue(
  text: unknown,
  secrets: readonly (string | undefined)[],
): string;

export declare function getDefaultSecretFilePath(homeDir?: string): string;

export declare function loadOrCreateProxySecret(options?: {
  envSecret?: string;
  secretFilePath?: string;
}): string;

export declare function resolveWranglerConfig(options?: {
  repoRoot?: string;
  configuredPath?: string;
}): string;

export declare function waitForTunnelDnsViaDoh(
  hostname: string,
  options?: {
    maxAttempts?: number;
    delayMs?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
    dohEndpoint?: string;
    isAborted?: () => boolean;
  },
): Promise<boolean>;

export declare function waitForTunnelHealth(
  tunnelUrl: string,
  options?: {
    maxAttempts?: number;
    delayMs?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
    useDohPreflight?: boolean;
    dohEndpoint?: string;
    isAborted?: () => boolean;
  },
): Promise<number>;
