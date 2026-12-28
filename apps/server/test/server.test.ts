import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryToolRegistry } from '@agam/runtime';
import type { AgamConfig, RuntimeEvent } from '@agam/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

const TEST_CONFIG: AgamConfig = {
  defaultPrivacyMode: 'local',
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
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agam-server-test-'));
  });

  afterAll(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('exposes health and sanitized config without leaking API keys', async () => {
    const app = createApp({
      config: TEST_CONFIG,
      dbPath: ':memory:',
      workspaceDir: join(tempDir, 'ws1'),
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

    const app = createApp({
      config: TEST_CONFIG,
      dbPath: ':memory:',
      workspaceDir: join(tempDir, 'ws2'),
      baseFetch: mockFetch,
      env: {},
    });

    const okRes = await app.request('/api/models/local?profile=lm-studio-default');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      baseUrl: 'http://localhost:1235/v1',
      models: ['meta-llama-3.1-8b-instruct', 'qwen/qwen4-35b-a3b'],
    });

    const blockedRes = await app.request(
      '/api/models/local?baseUrl=https://api.openai.com/v1',
    );
    expect(blockedRes.status).toBe(403);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('persists sessions & traces in SQLite and enforces one-way local mode locks', async () => {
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
      dbPath: ':memory:',
      workspaceDir: join(tempDir, 'ws3'),
      baseFetch: mockFetch,
      env: {},
    });

    const res = await app.request('/api/runs/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_1',
        prompt: 'Hi there',
        privacyMode: 'local',
      }),
    });

    expect(res.status).toBe(200);
    const sse = parseSseEvents(await res.text());
    const runtimeEvents = sse
      .filter((e) => e.event === 'runtime')
      .map((e) => e.data as RuntimeEvent);

    expect(runtimeEvents.map((e) => e.type)).toEqual(['step_start', 'token_delta', 'run_end']);

    // Verify persisted session list and trace replay endpoint
    const listRes = await app.request('/api/sessions');
    const listData = (await listRes.json()) as { sessions: Array<{ id: string; title: string }> };
    expect(listData.sessions).toHaveLength(1);
    expect(listData.sessions[0]).toMatchObject({ id: 'sess_1', title: 'Hi there' });

    const traceRes = await app.request('/api/sessions/sess_1/traces');
    expect(traceRes.status).toBe(200);
    const traceData = (await traceRes.json()) as {
      messages: Array<{ role: string; content: string }>;
      events: Array<{ event: RuntimeEvent }>;
    };
    expect(traceData.messages).toHaveLength(2);
    expect(traceData.events.map((e) => e.event.type)).toEqual(['step_start', 'run_end']);

    // Attempting to downgrade the same local session to cloud returns 403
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

  it('pauses on mutating tool, persists checkpoint to SQLite, and resumes via POST /api/runs/:id/approve', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_write_1',
                      type: 'function',
                      function: {
                        name: 'local-docs__write_markdown_summary',
                        arguments: JSON.stringify({ path: 'summary.md', content: '# OK' }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Summary written!' } }],
            usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    const writeSpy = vi.fn(async () => ({ status: 'ok' as const, output: { bytesWritten: 4 } }));
    const tools = new InMemoryToolRegistry().register({
      descriptor: {
        qualifiedName: 'local-docs__write_markdown_summary',
        server: 'local-docs',
        name: 'write_markdown_summary',
        description: 'Writes a markdown summary',
        inputSchema: { type: 'object' },
        safety: 'mutating',
        locality: 'local_only',
      },
      execute: writeSpy,
    });

    const app = createApp({
      config: TEST_CONFIG,
      dbPath: ':memory:',
      workspaceDir: join(tempDir, 'ws4'),
      tools,
      baseFetch: mockFetch,
      env: {},
    });

    // Step 1: initial run pauses on approval_required
    const runRes = await app.request('/api/runs/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess_hitl', prompt: 'Write summary' }),
    });
    const runSse = parseSseEvents(await runRes.text());
    const meta = runSse.find((e) => e.event === 'run_meta')?.data as { runId: string };
    const pausedEvents = runSse
      .filter((e) => e.event === 'runtime')
      .map((e) => e.data as RuntimeEvent);

    expect(writeSpy).not.toHaveBeenCalled();
    expect(pausedEvents.at(-1)).toMatchObject({
      type: 'approval_required',
      callId: 'call_write_1',
      name: 'write_markdown_summary',
    });

    // Step 2: approve via POST /api/runs/:id/approve
    const approveRes = await app.request(`/api/runs/${meta.runId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'call_write_1', approved: true }),
    });
    expect(approveRes.status).toBe(200);
    const resumedEvents = parseSseEvents(await approveRes.text())
      .filter((e) => e.event === 'runtime')
      .map((e) => e.data as RuntimeEvent);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(resumedEvents.map((e) => e.type)).toEqual([
      'tool_result',
      'step_start',
      'token_delta',
      'run_end',
    ]);
  });

  it('scopes uploaded files per session and supports deleting workspace files', async () => {
    const ws = join(tempDir, 'ws_upload');
    const app = createApp({
      config: TEST_CONFIG,
      dbPath: ':memory:',
      workspaceDir: ws,
      env: {},
    });

    const form = new FormData();
    form.append('file', new File(['# Private Note\nLocal only'], 'private-note.md', { type: 'text/markdown' }));

    const uploadRes = await app.request('/api/workspace/upload?sessionId=sess_a', {
      method: 'POST',
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    expect(readFileSync(join(ws, 'sess_a', 'private-note.md'), 'utf-8')).toContain('Private Note');

    // Session A sees the uploaded file; brand-new Session B starts empty
    const filesA = (await (await app.request('/api/workspace/files?sessionId=sess_a')).json()) as {
      files: Array<{ name: string }>;
    };
    expect(filesA.files.map((f) => f.name)).toEqual(['private-note.md']);

    const filesB = (await (await app.request('/api/workspace/files?sessionId=sess_b')).json()) as {
      files: Array<{ name: string }>;
    };
    expect(filesB.files).toEqual([]);

    // Removing the file from Session A deletes it cleanly
    const delRes = await app.request('/api/workspace/files/private-note.md?sessionId=sess_a', {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    const filesAfter = (await (await app.request('/api/workspace/files?sessionId=sess_a')).json()) as {
      files: Array<{ name: string }>;
    };
    expect(filesAfter.files).toEqual([]);
  });
});
