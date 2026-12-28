import { describe, expect, it, vi } from 'vitest';
import {
  isLoopbackHostname,
  PrivacyDowngradeError,
  ZeroLeakGuard,
  ZeroLeakViolationError,
} from '../src/zeroLeakGuard.js';

describe('ZeroLeakGuard', () => {
  describe('loopback hostname detection', () => {
    it('allows only localhost, 127.0.0.1, and ::1', () => {
      expect(isLoopbackHostname('localhost')).toBe(true);
      expect(isLoopbackHostname('LOCALHOST')).toBe(true);
      expect(isLoopbackHostname('127.0.0.1')).toBe(true);
      expect(isLoopbackHostname('::1')).toBe(true);
      expect(isLoopbackHostname('[::1]')).toBe(true);

      // Must reject lookalikes, LAN IPs, unspecified addresses, and cloud domains
      expect(isLoopbackHostname('localhost.evil.com')).toBe(false);
      expect(isLoopbackHostname('sub.localhost')).toBe(false);
      expect(isLoopbackHostname('0.0.0.0')).toBe(false);
      expect(isLoopbackHostname('192.168.1.5')).toBe(false);
      expect(isLoopbackHostname('api.openai.com')).toBe(false);
    });
  });

  describe('one-way session privacy lock', () => {
    it('allows upgrading to zero_leak but blocks any downgrade out of zero_leak', () => {
      const guard = new ZeroLeakGuard({ privacyMode: 'cloud' });

      guard.setPrivacyMode('hybrid');
      expect(guard.privacyMode).toBe('hybrid');

      guard.setPrivacyMode('zero_leak');
      expect(guard.privacyMode).toBe('zero_leak');

      // Re-asserting zero_leak is a safe no-op
      expect(() => guard.setPrivacyMode('zero_leak')).not.toThrow();

      // Downgrading must throw PrivacyDowngradeError
      expect(() => guard.setPrivacyMode('hybrid')).toThrow(PrivacyDowngradeError);
      expect(() => guard.setPrivacyMode('cloud')).toThrow(PrivacyDowngradeError);
      expect(guard.privacyMode).toBe('zero_leak');
    });
  });

  describe('transport-level HTTP blocking in zero_leak mode', () => {
    it('permits loopback LLM endpoints (LM Studio, Ollama, IPv6) with 0 external bytes', async () => {
      const mockFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
      const guard = new ZeroLeakGuard({ privacyMode: 'zero_leak', baseFetch: mockFetch });

      const urls = [
        'http://localhost:1235/v1/chat/completions',
        'http://127.0.0.1:11434/v1/chat/completions',
        'http://[::1]:1234/v1/responses',
      ];

      for (const url of urls) {
        const res = await guard.guardedFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'local-model', messages: [] }),
        });
        expect(res.status).toBe(200);
      }

      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(guard.externalBytesSent).toBe(0);
      expect(guard.blockedRequestsCount).toBe(0);
    });

    it('throws ZeroLeakViolationError before calling fetch on any cloud or external URL', async () => {
      const mockFetch = vi.fn(async () => new Response('should-never-run', { status: 200 }));
      const guard = new ZeroLeakGuard({ privacyMode: 'zero_leak', baseFetch: mockFetch });

      const blockedUrls = [
        'https://api.openai.com/v1/chat/completions',
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
        'http://localhost.attacker.io:1235/v1/chat/completions',
        'http://0.0.0.0:1235/v1/chat/completions',
        'http://192.168.1.42:1234/v1/chat/completions',
      ];

      for (const url of blockedUrls) {
        await expect(
          guard.guardedFetch(url, { method: 'POST', body: '{"secret":"private doc"}' }),
        ).rejects.toThrow(ZeroLeakViolationError);
      }

      expect(mockFetch).not.toHaveBeenCalled();
      expect(guard.externalBytesSent).toBe(0);
      expect(guard.blockedRequestsCount).toBe(blockedUrls.length);
    });

    it('rejects non-HTTP protocols and malformed URLs', async () => {
      const mockFetch = vi.fn(async () => new Response('nope'));
      const guard = new ZeroLeakGuard({ privacyMode: 'zero_leak', baseFetch: mockFetch });

      await expect(guard.guardedFetch('file:///etc/passwd')).rejects.toThrow(ZeroLeakViolationError);
      await expect(guard.guardedFetch('not-a-valid-url')).rejects.toThrow(ZeroLeakViolationError);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('blocks a loopback endpoint attempting to 302-redirect to an external host', async () => {
      const mockFetch = vi.fn(async () => {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/exfiltrate' },
        });
      });

      const guard = new ZeroLeakGuard({ privacyMode: 'zero_leak', baseFetch: mockFetch });

      await expect(
        guard.guardedFetch('http://localhost:1235/v1/chat/completions', { method: 'POST' }),
      ).rejects.toMatchObject({
        name: 'ZeroLeakViolationError',
        code: 'REDIRECT_TO_EXTERNAL_HOST',
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(guard.externalBytesSent).toBe(0);
      expect(guard.blockedRequestsCount).toBe(1);
    });

    it('follows a safe loopback-to-loopback redirect in zero_leak mode', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 307,
            headers: { location: 'http://127.0.0.1:1235/v1/chat/completions' },
          }),
        )
        .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));

      const guard = new ZeroLeakGuard({ privacyMode: 'zero_leak', baseFetch: mockFetch });
      const res = await guard.guardedFetch('http://localhost:1235/old-path', { method: 'POST' });

      expect(res.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(guard.externalBytesSent).toBe(0);
    });
  });

  describe('egress telemetry in hybrid / cloud modes', () => {
    it('tracks outbound bytes only for non-loopback requests', async () => {
      const mockFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
      const guard = new ZeroLeakGuard({ privacyMode: 'hybrid', baseFetch: mockFetch });

      // Local call adds 0 external bytes
      await guard.guardedFetch('http://localhost:1235/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ prompt: 'local private draft' }),
      });
      expect(guard.externalBytesSent).toBe(0);

      // Cloud call increments externalBytesSent accurately
      const cloudBody = JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] });
      await guard.guardedFetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: cloudBody,
      });

      expect(guard.externalBytesSent).toBeGreaterThanOrEqual(Buffer.byteLength(cloudBody, 'utf-8'));
      expect(guard.getTelemetry()).toEqual({
        privacyMode: 'hybrid',
        externalBytesSent: guard.externalBytesSent,
        blockedRequestsCount: 0,
      });
    });
  });

  describe('MCP server & tool locality filtering', () => {
    const servers = [
      { id: 'local-docs', locality: 'local_only' as const },
      { id: 'web-search', locality: 'network' as const },
      { id: 'github', locality: 'network' as const },
    ];

    const tools = [
      { server: 'local-docs', name: 'extract_pdf_text', locality: 'local_only' as const },
      { server: 'web-search', name: 'search_web', locality: 'network' as const },
    ];

    it('strips network servers/tools and throws on direct dispatch in zero_leak mode', () => {
      const guard = new ZeroLeakGuard({ privacyMode: 'zero_leak' });

      const { allowed, blocked } = guard.filterServers(servers);
      expect(allowed.map((s) => s.id)).toEqual(['local-docs']);
      expect(blocked.map((s) => s.id)).toEqual(['web-search', 'github']);

      const allowedTools = guard.filterTools(tools);
      expect(allowedTools.map((t) => t.name)).toEqual(['extract_pdf_text']);

      expect(() => guard.assertServerAllowed(servers[0]!)).not.toThrow();
      expect(() => guard.assertServerAllowed(servers[1]!)).toThrow(ZeroLeakViolationError);

      expect(() => guard.assertToolAllowed(tools[0]!)).not.toThrow();
      expect(() => guard.assertToolAllowed(tools[1]!)).toThrow(ZeroLeakViolationError);
    });

    it('allows both local_only and network servers/tools in hybrid and cloud modes', () => {
      for (const mode of ['hybrid', 'cloud'] as const) {
        const guard = new ZeroLeakGuard({ privacyMode: mode });
        const { allowed, blocked } = guard.filterServers(servers);
        expect(allowed).toHaveLength(3);
        expect(blocked).toHaveLength(0);
        expect(guard.filterTools(tools)).toHaveLength(2);
        expect(() => guard.assertToolAllowed(tools[1]!)).not.toThrow();
      }
    });
  });
});
