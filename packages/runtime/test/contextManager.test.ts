import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgamConfig, ContextConfig } from '@agam/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createInitialRunState } from '../src/agentRunner.js';
import { ContextManager, estimateMessagesTokens } from '../src/contextManager.js';
import { LocalGuard } from '../src/localGuard.js';
import { ModelRouter } from '../src/modelRouter.js';

const CONTEXT_CONFIG: ContextConfig = {
  maxContextTokens: 1024,
  compactionThresholdRatio: 0.75, // 768 tokens
  preserveRecentTurns: 2,
  spilloverThresholdBytes: 512,
};

const MODEL_CONFIG: AgamConfig = {
  defaultPrivacyMode: 'local',
  workspaceDir: './workspace',
  defaultLocalProfile: 'lm-studio',
  localProfiles: {
    'lm-studio': {
      preset: 'lm_studio',
      baseUrl: 'http://localhost:1235/v1',
      apiMode: 'chat_completions',
      model: 'qwen/qwen4-35b-a3b',
    },
  },
  cloudProfiles: {},
  context: CONTEXT_CONFIG,
  defaultBudget: {
    maxSteps: 6,
    maxInputTokens: 64000,
    maxCostUsd: 0.5,
    toolTimeoutMs: 5000,
  },
};

describe('ContextManager', () => {
  let spilloverDir: string;

  beforeAll(() => {
    spilloverDir = mkdtempSync(join(tmpdir(), 'agam-spillover-'));
  });

  afterAll(() => {
    if (spilloverDir) rmSync(spilloverDir, { recursive: true, force: true });
  });

  it('keeps small tool outputs inline and spills outputs above threshold to .agam/tmp/<callId>.log', async () => {
    const manager = new ContextManager({
      config: CONTEXT_CONFIG,
      spilloverDir,
      previewChars: 100,
    });

    const small = 'small output';
    expect(await manager.spillIfOversized('call_small', small)).toBe(small);

    const big = 'A'.repeat(2000);
    const spilled = await manager.spillIfOversized('call_big/1', big);

    expect(spilled).toContain('.agam/tmp/call_big_1.log');
    expect(spilled).toContain('2000 bytes');
    expect(spilled.length).toBeLessThan(big.length);

    const writtenPath = join(spilloverDir, 'call_big_1.log');
    expect(existsSync(writtenPath)).toBe(true);
    expect(readFileSync(writtenPath, 'utf-8')).toBe(big);
  });

  it('leaves prefix and history untouched below compaction threshold (KV-cache friendly)', async () => {
    const manager = new ContextManager({ config: CONTEXT_CONFIG, spilloverDir });
    const state = createInitialRunState('Static system prompt.');
    state.messages.push({ role: 'user', content: 'Hi' });
    state.messages.push({ role: 'assistant', content: 'Hello!' });

    const beforeSnapshot = JSON.stringify(state.messages);
    const event = await manager.compactIfNeeded(state);

    expect(event).toBeUndefined();
    expect(JSON.stringify(state.messages)).toBe(beforeSnapshot);
  });

  it('compacts older turns via the routine local model when threshold is exceeded while preserving system + recent turns', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '- User discussed Q1/Q2 revenue figures.\n- Files analyzed: report.pdf.',
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const guard = new LocalGuard('local', mockFetch);
    const router = new ModelRouter({ config: MODEL_CONFIG, guard, env: {} });
    const manager = new ContextManager({
      config: CONTEXT_CONFIG,
      spilloverDir,
      router,
    });

    const state = createInitialRunState('Static system prompt.');
    const filler = 'Detailed financial commentary. '.repeat(40); // ~1200 chars (~300 tokens each)
    state.messages.push(
      { role: 'user', content: `Turn 1: ${filler}` },
      { role: 'assistant', content: `Reply 1: ${filler}` },
      { role: 'user', content: `Turn 2: ${filler}` },
      { role: 'assistant', content: `Reply 2: ${filler}` },
      { role: 'user', content: 'Turn 3: Keep this recent user turn verbatim.' },
      { role: 'assistant', content: 'Reply 3: Keep this recent reply verbatim.' },
      { role: 'user', content: 'Turn 4: Latest question.' },
    );

    const tokensBefore = estimateMessagesTokens(state.messages);
    expect(tokensBefore).toBeGreaterThan(768);

    const event = await manager.compactIfNeeded(state);

    expect(event).toMatchObject({
      type: 'compaction',
      step: 1,
      tokensBefore,
    });
    if (event?.type !== 'compaction') throw new Error('Expected compaction event');
    expect(event.tokensAfter).toBeLessThan(event.tokensBefore);

    // System prompt stays byte-for-byte identical at index 0
    expect(state.messages[0]).toEqual({ role: 'system', content: 'Static system prompt.' });
    // Checkpoint summarizes turns 1 & 2
    expect(state.messages[1]?.content).toContain('Q1/Q2 revenue figures');
    // Most recent 2 user turns (Turn 3 + Reply 3 + Turn 4) preserved verbatim
    expect(state.messages.slice(2)).toEqual([
      { role: 'user', content: 'Turn 3: Keep this recent user turn verbatim.' },
      { role: 'assistant', content: 'Reply 3: Keep this recent reply verbatim.' },
      { role: 'user', content: 'Turn 4: Latest question.' },
    ]);
    // Local mode kept external bytes at 0 during compaction
    expect(guard.externalBytesSent).toBe(0);
  });
});
