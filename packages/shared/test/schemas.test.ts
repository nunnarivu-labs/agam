import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgamConfigSchema,
  ApproveToolRequestSchema,
  McpConfigSchema,
  RunBudgetSchema,
  RuntimeEventSchema,
  StartRunRequestSchema,
} from '../src/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('@agam/shared schemas', () => {
  it('validates the repository root agam.config.json with multiple local & cloud profiles', () => {
    const raw = JSON.parse(readFileSync(resolve(REPO_ROOT, 'agam.config.json'), 'utf-8'));
    const parsed = AgamConfigSchema.parse(raw);

    expect(parsed.defaultPrivacyMode).toBe('zero_leak');
    expect(parsed.defaultLocalProfile).toBe('lm-studio-default');
    expect(parsed.localProfiles['lm-studio-default']?.baseUrl).toBe('http://localhost:1235/v1');
    expect(parsed.localProfiles['ollama-default']?.baseUrl).toBe('http://localhost:11434/v1');
    expect(Object.keys(parsed.cloudProfiles)).toContain('openai-mini');
    expect(Object.keys(parsed.cloudProfiles)).toContain('gemini-flash');
    expect(parsed.defaultBudget.maxSteps).toBeGreaterThan(0);
  });

  it('rejects a defaultLocalProfile or defaultCloudProfile that does not exist', () => {
    const raw = JSON.parse(readFileSync(resolve(REPO_ROOT, 'agam.config.json'), 'utf-8'));

    const missingLocal = AgamConfigSchema.safeParse({
      ...raw,
      defaultLocalProfile: 'non-existent-local',
    });
    expect(missingLocal.success).toBe(false);

    const missingCloud = AgamConfigSchema.safeParse({
      ...raw,
      defaultCloudProfile: 'non-existent-cloud',
    });
    expect(missingCloud.success).toBe(false);
  });

  it('rejects non-HTTP URLs in a local profile', () => {
    const raw = JSON.parse(readFileSync(resolve(REPO_ROOT, 'agam.config.json'), 'utf-8'));
    const result = AgamConfigSchema.safeParse({
      ...raw,
      localProfiles: {
        ...raw.localProfiles,
        'bad-local': {
          preset: 'custom',
          baseUrl: 'ftp://localhost:1235/v1',
          apiMode: 'chat_completions',
          model: 'test',
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it('validates the repository root mcp.config.json', () => {
    const raw = JSON.parse(readFileSync(resolve(REPO_ROOT, 'mcp.config.json'), 'utf-8'));
    const parsed = McpConfigSchema.parse(raw);

    expect(parsed.servers).toHaveLength(1);
    expect(parsed.servers[0]?.id).toBe('local-docs');
    expect(parsed.servers[0]?.locality).toBe('local_only');
    expect(parsed.servers[0]?.transport).toBe('stdio');
  });

  it('validates both stdio and streamable_http MCP server configs', () => {
    const parsed = McpConfigSchema.parse({
      servers: [
        {
          id: 'local-docs',
          transport: 'stdio',
          locality: 'local_only',
          enabled: true,
          command: 'node',
          args: ['server.js'],
        },
        {
          id: 'web-search',
          transport: 'streamable_http',
          locality: 'network',
          enabled: true,
          url: 'https://mcp.example.com/v2',
          headers: { Authorization: 'Bearer token' },
        },
      ],
    });

    expect(parsed.servers).toHaveLength(2);
    expect(parsed.servers[1]?.transport).toBe('streamable_http');
  });

  it('rejects invalid RunBudget values', () => {
    expect(
      RunBudgetSchema.safeParse({
        maxSteps: 0,
        maxInputTokens: 1000,
        maxCostUsd: 1,
        toolTimeoutMs: 5000,
      }).success,
    ).toBe(false);

    expect(
      RunBudgetSchema.safeParse({
        maxSteps: 5,
        maxInputTokens: 1000,
        maxCostUsd: -0.01,
        toolTimeoutMs: 5000,
      }).success,
    ).toBe(false);
  });

  it('validates all RuntimeEvent discriminated union variants', () => {
    const events = [
      { type: 'step_start', step: 1, model: 'qwen3-8b', route: 'local' },
      { type: 'token_delta', step: 1, text: 'Hello' },
      {
        type: 'tool_call',
        step: 1,
        callId: 'call_1',
        server: 'local-docs',
        name: 'list_workspace_files',
        args: { dir: '.' },
      },
      {
        type: 'approval_required',
        step: 1,
        callId: 'call_2',
        server: 'local-docs',
        name: 'write_markdown_summary',
        args: { path: 'summary.md', content: '# Summary' },
        mrtr: {
          inputRequests: { confirm: { type: 'elicitation/create' } },
          requestState: 'opaque-state-token',
        },
      },
      {
        type: 'tool_result',
        step: 1,
        callId: 'call_1',
        ok: true,
        durationMs: 42,
        output: { files: ['report.pdf'] },
      },
      {
        type: 'compaction',
        step: 4,
        tokensBefore: 24500,
        tokensAfter: 6200,
      },
      {
        type: 'run_end',
        reason: 'completed',
        totalTokens: 1200,
        externalBytesSent: 0,
      },
    ];

    for (const event of events) {
      expect(RuntimeEventSchema.safeParse(event).success).toBe(true);
    }

    expect(
      RuntimeEventSchema.safeParse({
        type: 'run_end',
        reason: 'unknown_reason',
        totalTokens: 10,
        externalBytesSent: 0,
      }).success,
    ).toBe(false);
  });

  it('validates API request contracts including named profile selection', () => {
    const runReq = StartRunRequestSchema.parse({
      sessionId: 'sess_123',
      prompt: 'Summarize Q4 report',
      localProfile: 'ollama-default',
      cloudProfile: 'gemini-flash',
      localProviderOverride: {
        baseUrl: 'http://localhost:1235/v1',
      },
    });
    expect(runReq.localProfile).toBe('ollama-default');
    expect(runReq.cloudProfile).toBe('gemini-flash');
    expect(runReq.localProviderOverride?.baseUrl).toBe('http://localhost:1235/v1');

    const approveReq = ApproveToolRequestSchema.parse({
      callId: 'call_2',
      approved: true,
      inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
    });
    expect(approveReq.approved).toBe(true);
  });
});
