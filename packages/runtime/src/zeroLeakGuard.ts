import type { PrivacyMode, ToolLocality } from '@agam/shared';

export type ZeroLeakViolationCode =
  | 'INVALID_URL'
  | 'UNSUPPORTED_PROTOCOL'
  | 'NON_LOOPBACK_HOST'
  | 'REDIRECT_TO_EXTERNAL_HOST'
  | 'NETWORK_SERVER_BLOCKED'
  | 'NETWORK_TOOL_BLOCKED';

export class ZeroLeakViolationError extends Error {
  readonly code: ZeroLeakViolationCode;
  readonly target: string;

  constructor(code: ZeroLeakViolationCode, target: string, message: string) {
    super(message);
    this.name = 'ZeroLeakViolationError';
    this.code = code;
    this.target = target;
  }
}

export class PrivacyDowngradeError extends Error {
  readonly currentMode: PrivacyMode;
  readonly attemptedMode: PrivacyMode;

  constructor(currentMode: PrivacyMode, attemptedMode: PrivacyMode) {
    super(
      `Cannot downgrade session privacy mode from "${currentMode}" to "${attemptedMode}". Once locked to "zero_leak", a session cannot be relaxed.`,
    );
    this.name = 'PrivacyDowngradeError';
    this.currentMode = currentMode;
    this.attemptedMode = attemptedMode;
  }
}

/**
 * Exact loopback hostnames allowed in Zero-Leak Mode.
 * Note: WHATWG URL.hostname retains brackets around IPv6 literals (e.g. "[::1]").
 */
const ALLOWED_LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  return ALLOWED_LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

export function parseHttpUrl(input: string | URL): URL {
  let parsed: URL;
  try {
    parsed = input instanceof URL ? new URL(input.toString()) : new URL(input);
  } catch {
    throw new ZeroLeakViolationError(
      'INVALID_URL',
      String(input),
      `Blocked request with invalid URL: "${String(input)}"`,
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ZeroLeakViolationError(
      'UNSUPPORTED_PROTOCOL',
      parsed.toString(),
      `Blocked request using unsupported protocol "${parsed.protocol}". Only http: and https: are permitted.`,
    );
  }

  return parsed;
}

function estimateBodyBytes(body: RequestInit['body']): number {
  if (body == null) {
    return 0;
  }
  if (typeof body === 'string') {
    return Buffer.byteLength(body, 'utf-8');
  }
  if (body instanceof Uint8Array) {
    return body.byteLength;
  }
  if (ArrayBuffer.isView(body)) {
    return body.byteLength;
  }
  if (body instanceof ArrayBuffer) {
    return body.byteLength;
  }
  if (body instanceof URLSearchParams) {
    return Buffer.byteLength(body.toString(), 'utf-8');
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return body.size;
  }
  return 0;
}

function estimateHeadersAndUrlBytes(url: URL, headers?: RequestInit['headers']): number {
  let total = Buffer.byteLength(url.toString(), 'utf-8');
  if (!headers) {
    return total;
  }

  const normalized = new Headers(headers);
  normalized.forEach((value, key) => {
    total += Buffer.byteLength(key, 'utf-8') + Buffer.byteLength(value, 'utf-8') + 4;
  });
  return total;
}

export interface ZeroLeakTelemetry {
  privacyMode: PrivacyMode;
  externalBytesSent: number;
  blockedRequestsCount: number;
}

export interface ZeroLeakGuardOptions {
  privacyMode: PrivacyMode;
  baseFetch?: typeof fetch;
  /** Maximum local-to-local redirects allowed in zero_leak mode (default: 3) */
  maxLocalRedirects?: number;
}

/**
 * Transport-level privacy enforcement boundary for an Agam session.
 *
 * Guarantees:
 * 1. One-way lock: once a session is in `zero_leak`, it cannot be downgraded mid-session.
 * 2. Loopback-only HTTP transport: in `zero_leak` mode, any non-loopback host or external redirect
 *    throws `ZeroLeakViolationError` before bytes leave the process.
 * 3. MCP locality filtering: strips and blocks all `network`-tagged servers and tools in `zero_leak`.
 * 4. Egress telemetry: tracks outbound bytes sent to non-loopback hosts (`0` in `zero_leak`).
 */
export class ZeroLeakGuard {
  private _privacyMode: PrivacyMode;
  private _externalBytesSent = 0;
  private _blockedRequestsCount = 0;
  private readonly baseFetch: typeof fetch;
  private readonly maxLocalRedirects: number;

  constructor(options: ZeroLeakGuardOptions) {
    this._privacyMode = options.privacyMode;
    this.baseFetch = options.baseFetch ?? globalThis.fetch.bind(globalThis);
    this.maxLocalRedirects = options.maxLocalRedirects ?? 3;
  }

  get privacyMode(): PrivacyMode {
    return this._privacyMode;
  }

  get externalBytesSent(): number {
    return this._externalBytesSent;
  }

  get blockedRequestsCount(): number {
    return this._blockedRequestsCount;
  }

  getTelemetry(): ZeroLeakTelemetry {
    return {
      privacyMode: this._privacyMode,
      externalBytesSent: this._externalBytesSent,
      blockedRequestsCount: this._blockedRequestsCount,
    };
  }

  /**
   * Transitions session privacy mode.
   * Upgrading to `zero_leak` is permitted; downgrading out of `zero_leak` throws `PrivacyDowngradeError`.
   */
  setPrivacyMode(nextMode: PrivacyMode): void {
    if (this._privacyMode === 'zero_leak' && nextMode !== 'zero_leak') {
      throw new PrivacyDowngradeError(this._privacyMode, nextMode);
    }
    this._privacyMode = nextMode;
  }

  /**
   * Validates that a target URL is permitted under the current privacy mode.
   * Throws `ZeroLeakViolationError` before any network I/O when blocked.
   */
  assertUrlAllowed(input: string | URL): URL {
    let parsed: URL;
    try {
      parsed = parseHttpUrl(input);
    } catch (err) {
      this._blockedRequestsCount += 1;
      throw err;
    }

    if (this._privacyMode === 'zero_leak' && !isLoopbackHostname(parsed.hostname)) {
      this._blockedRequestsCount += 1;
      throw new ZeroLeakViolationError(
        'NON_LOOPBACK_HOST',
        parsed.toString(),
        `Zero-Leak Mode blocked outbound request to non-loopback host "${parsed.hostname}" (${parsed.origin}). Only localhost, 127.0.0.1, and ::1 are permitted.`,
      );
    }

    return parsed;
  }

  /**
   * Drop-in guarded replacement for `fetch`.
   * All LLM adapters and Streamable HTTP MCP transports MUST route through this method.
   */
  readonly guardedFetch: typeof fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl = input instanceof Request ? input.url : input;
    const parsedUrl = this.assertUrlAllowed(rawUrl);

    if (this._privacyMode === 'zero_leak') {
      return this.fetchWithLoopbackRedirectGuard(input, parsedUrl, init, 0);
    }

    const isExternal = !isLoopbackHostname(parsedUrl.hostname);
    if (isExternal) {
      const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      const bodyBytes = estimateBodyBytes(init?.body);
      const metaBytes = estimateHeadersAndUrlBytes(parsedUrl, headers);
      this._externalBytesSent += bodyBytes + metaBytes;
    }

    return this.baseFetch(input, init);
  };

  private async fetchWithLoopbackRedirectGuard(
    input: string | URL | Request,
    parsedUrl: URL,
    init: RequestInit | undefined,
    redirectDepth: number,
  ): Promise<Response> {
    const response = await this.baseFetch(input, {
      ...init,
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location) {
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, parsedUrl);
        } catch {
          this._blockedRequestsCount += 1;
          throw new ZeroLeakViolationError(
            'REDIRECT_TO_EXTERNAL_HOST',
            location,
            `Zero-Leak Mode blocked malformed redirect Location "${location}".`,
          );
        }

        if (
          (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') ||
          !isLoopbackHostname(nextUrl.hostname)
        ) {
          this._blockedRequestsCount += 1;
          throw new ZeroLeakViolationError(
            'REDIRECT_TO_EXTERNAL_HOST',
            nextUrl.toString(),
            `Zero-Leak Mode blocked redirect from "${parsedUrl.origin}" to external host "${nextUrl.hostname}".`,
          );
        }

        if (redirectDepth < this.maxLocalRedirects) {
          return this.fetchWithLoopbackRedirectGuard(nextUrl, nextUrl, init, redirectDepth + 1);
        }
      }
    }

    return response;
  }

  isLocalityAllowed(locality: ToolLocality): boolean {
    if (this._privacyMode === 'zero_leak') {
      return locality === 'local_only';
    }
    return true;
  }

  filterServers<T extends { id: string; locality: ToolLocality }>(
    servers: readonly T[],
  ): { allowed: T[]; blocked: T[] } {
    const allowed: T[] = [];
    const blocked: T[] = [];
    for (const server of servers) {
      if (this.isLocalityAllowed(server.locality)) {
        allowed.push(server);
      } else {
        blocked.push(server);
      }
    }
    return { allowed, blocked };
  }

  filterTools<T extends { name: string; locality: ToolLocality }>(tools: readonly T[]): T[] {
    return tools.filter((tool) => this.isLocalityAllowed(tool.locality));
  }

  assertServerAllowed(server: { id: string; locality: ToolLocality }): void {
    if (!this.isLocalityAllowed(server.locality)) {
      this._blockedRequestsCount += 1;
      throw new ZeroLeakViolationError(
        'NETWORK_SERVER_BLOCKED',
        server.id,
        `Zero-Leak Mode blocked connection to network MCP server "${server.id}". Only "local_only" servers are permitted.`,
      );
    }
  }

  assertToolAllowed(tool: { server?: string; name: string; locality: ToolLocality }): void {
    if (!this.isLocalityAllowed(tool.locality)) {
      const label = tool.server ? `${tool.server}__${tool.name}` : tool.name;
      this._blockedRequestsCount += 1;
      throw new ZeroLeakViolationError(
        'NETWORK_TOOL_BLOCKED',
        label,
        `Zero-Leak Mode blocked invocation of network tool "${label}". Only "local_only" tools are permitted.`,
      );
    }
  }
}
