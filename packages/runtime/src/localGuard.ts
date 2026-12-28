import type { PrivacyMode, ToolLocality } from '@agam/shared';

export class LocalModeViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalModeViolationError';
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackUrl(input: string | URL): boolean {
  const url = input instanceof URL ? input : new URL(input);
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  );
}

function getBodyByteLength(body: RequestInit['body']): number {
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf-8');
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  return 0;
}

/**
 * Transport-level Local Mode Guard.
 *
 * When `privacyMode === 'local'`:
 *  1. Cannot be downgraded mid-session.
 *  2. Blocks any HTTP request to non-loopback hosts (only localhost, 127.0.0.1, ::1 allowed).
 *  3. Strips and blocks any `network`-tagged MCP servers or tools.
 *  4. Keeps `externalBytesSent` at 0.
 */
export class LocalGuard {
  private _privacyMode: PrivacyMode;
  private _externalBytesSent = 0;
  private readonly baseFetch: typeof fetch;

  constructor(privacyMode: PrivacyMode, baseFetch?: typeof fetch) {
    this._privacyMode = privacyMode;
    this.baseFetch = baseFetch ?? globalThis.fetch.bind(globalThis);
  }

  get privacyMode(): PrivacyMode {
    return this._privacyMode;
  }

  get externalBytesSent(): number {
    return this._externalBytesSent;
  }

  setPrivacyMode(nextMode: PrivacyMode): void {
    if (this._privacyMode === 'local' && nextMode !== 'local') {
      throw new LocalModeViolationError(
        `Cannot downgrade session privacy mode from "local" to "${nextMode}".`,
      );
    }
    this._privacyMode = nextMode;
  }

  readonly guardedFetch: typeof fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl = input instanceof Request ? input.url : input;
    let url: URL;
    try {
      url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
    } catch {
      throw new LocalModeViolationError(`Invalid request URL: "${String(rawUrl)}"`);
    }

    const local = isLoopbackUrl(url);

    if (this._privacyMode === 'local' && !local) {
      throw new LocalModeViolationError(
        `Local Mode blocked outbound request to "${url.hostname}". Only localhost, 127.0.0.1, and ::1 are allowed.`,
      );
    }

    if (!local) {
      this._externalBytesSent +=
        getBodyByteLength(init?.body) + Buffer.byteLength(url.toString(), 'utf-8');
    }

    return this.baseFetch(input, init);
  };

  filterByLocality<T extends { locality: ToolLocality }>(items: readonly T[]): T[] {
    if (this._privacyMode !== 'local') return [...items];
    return items.filter((item) => item.locality === 'local_only');
  }

  assertLocalityAllowed(label: string, locality: ToolLocality): void {
    if (this._privacyMode === 'local' && locality !== 'local_only') {
      throw new LocalModeViolationError(
        `Local Mode blocked network item "${label}". Only "local_only" tools/servers are allowed.`,
      );
    }
  }
}
