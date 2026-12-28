import { describe, expect, it, vi } from 'vitest';
import {
  isLoopbackUrl,
  LocalGuard,
  LocalModeViolationError,
} from '../src/localGuard.js';

describe('LocalGuard', () => {
  it('recognizes only localhost, 127.0.0.1, and ::1 over http(s) as loopback', () => {
    expect(isLoopbackUrl('http://localhost:1235/v1')).toBe(true);
    expect(isLoopbackUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:1234/v1')).toBe(true);

    expect(isLoopbackUrl('https://api.openai.com/v1')).toBe(false);
    expect(isLoopbackUrl('http://localhost.evil.com/v1')).toBe(false);
    expect(isLoopbackUrl('http://192.168.1.5:1234/v1')).toBe(false);
    expect(isLoopbackUrl('file:///etc/passwd')).toBe(false);
  });

  it('prevents downgrading out of local mode once locked', () => {
    const guard = new LocalGuard('hybrid');
    guard.setPrivacyMode('local');
    expect(guard.privacyMode).toBe('local');

    expect(() => guard.setPrivacyMode('hybrid')).toThrow(LocalModeViolationError);
    expect(() => guard.setPrivacyMode('cloud')).toThrow(LocalModeViolationError);
  });

  it('allows loopback fetches and blocks cloud URLs before fetch runs in local mode', async () => {
    const mockFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    const guard = new LocalGuard('local', mockFetch);

    // Local LM Studio works and logs 0 external bytes
    const res = await guard.guardedFetch('http://localhost:1235/v1/chat/completions', {
      method: 'POST',
      body: '{"model":"local-model"}',
    });
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(guard.externalBytesSent).toBe(0);

    // Cloud URL throws before reaching mockFetch
    await expect(
      guard.guardedFetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        body: '{"secret":"private"}',
      }),
    ).rejects.toThrow(LocalModeViolationError);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(guard.externalBytesSent).toBe(0);
  });

  it('counts outbound bytes only for non-loopback calls in hybrid/cloud mode', async () => {
    const mockFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    const guard = new LocalGuard('hybrid', mockFetch);

    await guard.guardedFetch('http://localhost:1235/v1/chat/completions', {
      method: 'POST',
      body: '{"prompt":"local"}',
    });
    expect(guard.externalBytesSent).toBe(0);

    const body = JSON.stringify({ model: 'gpt-4o-mini', input: 'hello' });
    await guard.guardedFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body,
    });
    expect(guard.externalBytesSent).toBeGreaterThanOrEqual(Buffer.byteLength(body, 'utf-8'));
  });

  it('strips and blocks network MCP servers/tools in local mode', () => {
    const items = [
      { id: 'local-docs', locality: 'local_only' as const },
      { id: 'web-search', locality: 'network' as const },
    ];

    const localGuard = new LocalGuard('local');
    expect(localGuard.filterByLocality(items).map((i) => i.id)).toEqual(['local-docs']);
    expect(() => localGuard.assertLocalityAllowed('local-docs', 'local_only')).not.toThrow();
    expect(() => localGuard.assertLocalityAllowed('web-search', 'network')).toThrow(
      LocalModeViolationError,
    );

    const hybrid = new LocalGuard('hybrid');
    expect(hybrid.filterByLocality(items)).toHaveLength(2);
    expect(() => hybrid.assertLocalityAllowed('web-search', 'network')).not.toThrow();
  });
});
