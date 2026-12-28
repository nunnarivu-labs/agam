import type { AgamConfig, RuntimeEvent } from '@agam/shared';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

const TEST_CONFIG: AgamConfig = {
  defaultPrivacyMode: 'zero_leak',
  workspaceDir: './workspace',
  defaultLocalProfile: 'lm-studio-default',
  defaultCloudProfile: 'openai-mini',
  localProfiles: {
    'lm-studio-default': {
      label: 'LM Studio (localhost:1235)',
      preset: 'lm_studio',
      baseUrl: 'http://localhost:1235/v1',
      apiMode: 'chat_completions',
      model: 'qwen/qwen4-35b-a3b',
      apiKey: 'secret-local-token',
    },
  },
  cloudProfiles: {
    'openai-mini': {
      label: 'OpenAI GPT-4o Mini',
      enabled: false,
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiMode: 'chat_completions',
      model: 'gpt-4o-mini',
      apiKeyEnvVar: 'OPENAI_API_KEY',
    },
  },
  context: {
    maxContextTokens: 32768,
    compactionThresholdRatio: 0.75,
    preserveRecentTurns: 4,
    spilloverThresholdBytes: 8192,
  },
  defaultBudget: {
    maxSteps: 6,
    maxInputTokens: 64000,
    maxCostUsd: 0.5,
    toolTimeoutMs: 5000,
  },
};

function parseSseEvents(rawText: string): Array<{ event: string; data: unknown }> {
  const blocks = rawText.trim().split(/\r?\n\r?\n/);
  const parsed: Array<{ event: string; data: unknown }> = [];
  for (const block of blocks) {
    let event = 'message';
    let data = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) parsed.push({ event, data: JSON.parse(data) });
  }
  return parsed;
}

describe('@agam/server', () => {
  it('exposes health and sanitized config without leaking API keys', async () => {
    const app = createApp({
      config: TEST_CONFIG,
      env: { OPENAI_API_KEY: 'sk-super-secret' },
    });

    const healthRes = await app.request('/api/health');
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const configRes = await app.request('/api/config');
    expect(configRes.status).toBe(200);
    const bodyText = await configRes.text();
    expect(bodyText).not.toContain('sk-super-secret');
    expect(bodyText).not.toContain('secret-local-token');

    const cfg = JSON.parse(bodyText);
    expect(cfg.defaultLocalProfile).toBe('lm-studio-default');
    expect(cfg.cloudProfiles['openai-mini'].hasApiKey).toBe(true);
  });

  it('discovers local models from /v1/models and blocks non-loopback discovery URLs', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'qwen/qwen4-35b-a3b' },
            { id: 'meta-llama-3.1-8b-instruct' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const app = createApp({ config: TEST_CONFIG, baseFetch: mockFetch, env: {} });

    const okRes = await app.request('/api/models/local?profile=lm-studio-default');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      baseUrl: 'http://localhost:1235/v1',
      models: ['meta-llama-3.1-8b-instruct', 'qwen/qwen4-35b-a3b'],
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:1235/v1/models',
      expect.objectContaining({ method: 'GET' }),
    );

    // Non-loopback URL must be blocked by ZeroLeakGuard
    const blockedRes = await app.request(
      '/api/models/local?baseUrl=https://api.openai.com/v1',
    );
    expect(blockedRes.status).toBe(403);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('streams RuntimeEvents over SSE and enforces one-way zero_leak session locks', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Hello from local Qwen!' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const app = createApp({
      config: TEST_CONFIG,
      baseFetch: mockFetch,
      env: {},
    });

    const res = await app.request('/api/runs/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_1',
        prompt: 'Hi',
        privacyMode: 'zero_leak',
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const sse = parseSseEvents(await res.text());
    const runtimeEvents = sse
      .filter((e) => e.event === 'runtime')
      .map((e) => e.data as RuntimeEvent);

    expect(runtimeEvents.map((e) => e.type)).toEqual(['step_start', 'token_delta', 'run_end']);
    expect(runtimeEvents.at(-1)).toMatchObject({
      type: 'run_end',
      reason: 'completed',
      externalBytesSent: 0,
    });

    // Attempting to downgrade the same zero_leak session to cloud returns 403
    const downgradeRes = await app.request('/api/runs/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_1',
        prompt: 'Switch to cloud',
        privacyMode: 'cloud',
      }),
    });
    expect(downgradeRes.status).toBe(403);
  });
});
