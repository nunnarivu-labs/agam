import type { AgamConfig, RuntimeEvent } from '@agam/shared';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentRunner, createInitialRunState } from '../src/agentRunner.js';
import { ModelRouter } from '../src/modelRouter.js';
import { fromSafeParseSchema, InMemoryToolRegistry } from '../src/toolRegistry.js';
import { ZeroLeakGuard } from '../src/zeroLeakGuard.js';

const TEST_CONFIG: AgamConfig = {
  defaultPrivacyMode: 'zero_leak',
  workspaceDir: './workspace',
  defaultLocalProfile: 'lm-studio',
  localProfiles: {
    'lm-studio': {
      preset: 'lm_studio',
      baseUrl: 'http://localhost:1235/v1',
      apiMode: 'chat_completions',
      model: 'qwen3-8b',
    },
  },
  cloudProfiles: {},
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

function jsonChatResponse(opts: {
  content?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  promptTokens?: number;
  completionTokens?: number;
}): Response {
  const prompt = opts.promptTokens ?? 50;
  const completion = opts.completionTokens ?? 20;
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: 'assistant',
            content: opts.content ?? '',
            tool_calls: opts.toolCalls?.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments },
            })),
          },
        },
      ],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

async function collectEvents(gen: AsyncGenerator<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  return events;
}

describe('AgentRunner', () => {
  it('runs a multi-step tool call loop and emits the full RuntimeEvent sequence', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonChatResponse({
          toolCalls: [
            { id: 'call_1', name: 'local-docs__add', arguments: JSON.stringify({ a: 2, b: 3 }) },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonChatResponse({ content: 'The sum is 5.' }));

    const guard = new ZeroLeakGuard('zero_leak', mockFetch);
    const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });
    const tools = new InMemoryToolRegistry().register({
      descriptor: {
        qualifiedName: 'local-docs__add',
        server: 'local-docs',
        name: 'add',
        description: 'Add two numbers',
        inputSchema: { type: 'object' },
        safety: 'read_only',
        locality: 'local_only',
      },
      validateArgs: fromSafeParseSchema(z.object({ a: z.number(), b: z.number() })),
      execute: async (args) => {
        const { a, b } = args as { a: number; b: number };
        return { status: 'ok', output: { sum: a + b } };
      },
    });

    const runner = new AgentRunner({
      router,
      guard,
      tools,
      budget: TEST_CONFIG.defaultBudget,
    });

    const events = await collectEvents(runner.run('What is 2 + 3?'));

    expect(events.map((e) => e.type)).toEqual([
      'step_start',
      'tool_call',
      'tool_result',
      'step_start',
      'token_delta',
      'run_end',
    ]);
    expect(events.at(-1)).toEqual({
      type: 'run_end',
      reason: 'completed',
      totalTokens: 140,
      externalBytesSent: 0,
    });
  });

  it('self-corrects malformed JSON and schema validation errors by feeding errors back to the model', async () => {
    const mockFetch = vi
      .fn()
      // Step 1: invalid JSON
      .mockResolvedValueOnce(
        jsonChatResponse({
          toolCalls: [{ id: 'call_bad_json', name: 'local-docs__add', arguments: '{not-json' }],
        }),
      )
      // Step 2: valid JSON, wrong types (string instead of number)
      .mockResolvedValueOnce(
        jsonChatResponse({
          toolCalls: [
            { id: 'call_bad_schema', name: 'local-docs__add', arguments: '{"a":"two","b":3}' },
          ],
        }),
      )
      // Step 3: corrected arguments
      .mockResolvedValueOnce(
        jsonChatResponse({
          toolCalls: [{ id: 'call_good', name: 'local-docs__add', arguments: '{"a":2,"b":3}' }],
        }),
      )
      // Step 4: final answer
      .mockResolvedValueOnce(jsonChatResponse({ content: 'Fixed! The answer is 5.' }));

    const guard = new ZeroLeakGuard('zero_leak', mockFetch);
    const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });
    const executeSpy = vi.fn(async (args: unknown) => {
      const { a, b } = args as { a: number; b: number };
      return { status: 'ok' as const, output: { sum: a + b } };
    });

    const tools = new InMemoryToolRegistry().register({
      descriptor: {
        qualifiedName: 'local-docs__add',
        server: 'local-docs',
        name: 'add',
        description: 'Add two numbers',
        inputSchema: { type: 'object' },
        safety: 'read_only',
        locality: 'local_only',
      },
      validateArgs: fromSafeParseSchema(z.object({ a: z.number(), b: z.number() })),
      execute: executeSpy,
    });

    const runner = new AgentRunner({
      router,
      guard,
      tools,
      budget: TEST_CONFIG.defaultBudget,
      maxValidationRetries: 2,
    });

    const state = createInitialRunState();
    const events = await collectEvents(runner.run('Add 2 and 3', state));

    // Tool only executed once — the 2 malformed calls were caught before execution
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'tool_result' && !e.ok)).toHaveLength(2);
    expect(events.filter((e) => e.type === 'tool_result' && e.ok)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'run_end', reason: 'completed' });
  });

  it('halts infinite tool loops when maxSteps is reached', async () => {
    const mockFetch = vi.fn(async () =>
      jsonChatResponse({
        toolCalls: [{ id: 'loop_call', name: 'local-docs__ping', arguments: '{}' }],
      }),
    );

    const guard = new ZeroLeakGuard('zero_leak', mockFetch);
    const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });
    const tools = new InMemoryToolRegistry().register({
      descriptor: {
        qualifiedName: 'local-docs__ping',
        server: 'local-docs',
        name: 'ping',
        description: 'Ping',
        inputSchema: { type: 'object' },
        safety: 'read_only',
        locality: 'local_only',
      },
      execute: async () => ({ status: 'ok', output: 'pong' }),
    });

    const runner = new AgentRunner({
      router,
      guard,
      tools,
      budget: { ...TEST_CONFIG.defaultBudget, maxSteps: 3 },
    });

    const events = await collectEvents(runner.run('Loop forever'));

    expect(events.filter((e) => e.type === 'step_start')).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ type: 'run_end', reason: 'max_steps' });
  });

  it('pauses on mutating tools for HITL approval and resumes cleanly on approve or reject', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonChatResponse({
          toolCalls: [
            {
              id: 'call_write',
              name: 'local-docs__write_summary',
              arguments: JSON.stringify({ path: 'summary.md', content: '# Notes' }),
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonChatResponse({ content: 'Saved summary.md.' }));

    const guard = new ZeroLeakGuard('zero_leak', mockFetch);
    const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });
    const writeSpy = vi.fn(async () => ({ status: 'ok' as const, output: { written: true } }));

    const tools = new InMemoryToolRegistry().register({
      descriptor: {
        qualifiedName: 'local-docs__write_summary',
        server: 'local-docs',
        name: 'write_summary',
        description: 'Write markdown file',
        inputSchema: { type: 'object' },
        safety: 'mutating',
        locality: 'local_only',
      },
      execute: writeSpy,
    });

    const runner = new AgentRunner({
      router,
      guard,
      tools,
      budget: TEST_CONFIG.defaultBudget,
    });

    const state = createInitialRunState();
    const firstPart = await collectEvents(runner.run('Write a summary', state));

    // Paused BEFORE running the mutating tool
    expect(writeSpy).not.toHaveBeenCalled();
    expect(firstPart.at(-1)).toMatchObject({
      type: 'approval_required',
      callId: 'call_write',
      name: 'write_summary',
      args: { path: 'summary.md', content: '# Notes' },
    });
    expect(state.pendingApproval?.callId).toBe('call_write');

    // Resume with approval
    const resumedPart = await collectEvents(
      runner.resumeAfterApproval(state, { approved: true }),
    );
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(state.pendingApproval).toBeUndefined();
    expect(resumedPart.map((e) => e.type)).toEqual([
      'tool_result',
      'step_start',
      'token_delta',
      'run_end',
    ]);
    expect(resumedPart.at(-1)).toMatchObject({ type: 'run_end', reason: 'completed' });
  });

  it('enforces toolTimeoutMs when a tool hangs', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonChatResponse({
          toolCalls: [{ id: 'call_slow', name: 'local-docs__slow', arguments: '{}' }],
        }),
      )
      .mockResolvedValueOnce(jsonChatResponse({ content: 'The tool timed out.' }));

    const guard = new ZeroLeakGuard('zero_leak', mockFetch);
    const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });
    const tools = new InMemoryToolRegistry().register({
      descriptor: {
        qualifiedName: 'local-docs__slow',
        server: 'local-docs',
        name: 'slow',
        description: 'Hangs forever',
        inputSchema: { type: 'object' },
        safety: 'read_only',
        locality: 'local_only',
      },
      execute: async () => new Promise(() => {}),
    });

    const runner = new AgentRunner({
      router,
      guard,
      tools,
      budget: { ...TEST_CONFIG.defaultBudget, toolTimeoutMs: 40 },
    });

    const events = await collectEvents(runner.run('Run slow tool'));
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toMatchObject({
      type: 'tool_result',
      callId: 'call_slow',
      ok: false,
      output: { error: 'Tool execution timed out after 40ms' },
    });
  });

  it('strips network tools from the LLM prompt and blocks direct calls in zero_leak mode', async () => {
    let sentTools: unknown;
    const mockFetch = vi
      .fn()
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { tools?: unknown };
        sentTools = body.tools;
        // Simulate a hallucinated/injected call to the hidden network tool
        return jsonChatResponse({
          toolCalls: [{ id: 'call_net', name: 'web__search', arguments: '{"q":"secret"}' }],
        });
      })
      .mockResolvedValueOnce(jsonChatResponse({ content: 'Cannot access the web in Zero-Leak Mode.' }));

    const guard = new ZeroLeakGuard('zero_leak', mockFetch);
    const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });
    const netSpy = vi.fn(async () => ({ status: 'ok' as const, output: 'leaked' }));

    const tools = new InMemoryToolRegistry().register({
      descriptor: {
        qualifiedName: 'web__search',
        server: 'web',
        name: 'search',
        description: 'Search the internet',
        inputSchema: { type: 'object' },
        safety: 'read_only',
        locality: 'network',
      },
      execute: netSpy,
    });

    const runner = new AgentRunner({
      router,
      guard,
      tools,
      budget: TEST_CONFIG.defaultBudget,
    });

    const events = await collectEvents(runner.run('Search web for my secret'));

    expect(sentTools).toBeUndefined();
    expect(netSpy).not.toHaveBeenCalled();
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toMatchObject({ ok: false });
    expect(events.at(-1)).toMatchObject({ type: 'run_end', externalBytesSent: 0 });
  });
});
