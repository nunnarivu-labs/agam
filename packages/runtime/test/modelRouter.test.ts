import type { AgamConfig } from '@agam/shared';
import { describe, expect, it, vi } from 'vitest';
import { ModelRouter, type ModelTurnResult } from '../src/modelRouter.js';
import { ZeroLeakGuard, ZeroLeakViolationError } from '../src/zeroLeakGuard.js';

const TEST_CONFIG: AgamConfig = {
  defaultPrivacyMode: 'zero_leak',
  workspaceDir: './workspace',
  defaultLocalProfile: 'lm-studio',
  defaultCloudProfile: 'openai-mini',
  localProfiles: {
    'lm-studio': {
      preset: 'lm_studio',
      baseUrl: 'http://localhost:1235/v1',
      apiMode: 'chat_completions',
      model: 'qwen3-8b',
    },
    'lm-studio-responses': {
      preset: 'lm_studio',
      baseUrl: 'http://localhost:1235/v1',
      apiMode: 'responses',
      model: 'qwen3-8b',
    },
    ollama: {
      preset: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiMode: 'chat_completions',
      model: 'qwen2.5:14b',
    },
  },
  cloudProfiles: {
    'openai-mini': {
      enabled: true,
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiMode: 'chat_completions',
      model: 'gpt-4o-mini',
      apiKeyEnvVar: 'OPENAI_API_KEY',
      inputCostPer1MTokensUsd: 0.15,
      outputCostPer1MTokensUsd: 0.6,
    },
    'disabled-cloud': {
      enabled: false,
      provider: 'gemini_compat',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiMode: 'chat_completions',
      model: 'gemini-2.5-flash',
      apiKeyEnvVar: 'GEMINI_API_KEY',
    },
  },
  context: {
    maxContextTokens: 32768,
    compactionThresholdRatio: 0.75,
    preserveRecentTurns: 4,
    spilloverThresholdBytes: 8192,
  },
  defaultBudget: {
    maxSteps: 10,
    maxInputTokens: 64000,
    maxCostUsd: 0.5,
    toolTimeoutMs: 30000,
  },
};

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('ModelRouter', () => {
  describe('route resolution', () => {
    it('forces local routing in zero_leak mode even for complex or escalated tasks', () => {
      const guard = new ZeroLeakGuard('zero_leak');
      const router = new ModelRouter({
        config: TEST_CONFIG,
        guard,
        env: { OPENAI_API_KEY: 'sk-test' },
      });

      expect(router.resolveTarget({ task: 'complex' }).route).toBe('local');
      expect(router.resolveTarget({ task: 'escalated' }).route).toBe('local');
      expect(router.resolveTarget({ localProfile: 'ollama' }).baseUrl).toBe(
        'http://127.0.0.1:11434/v1',
      );
    });

    it('cascades routine -> local and complex/escalated -> cloud in hybrid mode', () => {
      const guard = new ZeroLeakGuard('hybrid');
      const router = new ModelRouter({
        config: TEST_CONFIG,
        guard,
        env: { OPENAI_API_KEY: 'sk-test' },
      });

      expect(router.resolveTarget({ task: 'routine' })).toMatchObject({
        route: 'local',
        model: 'qwen3-8b',
      });
      expect(router.resolveTarget({ task: 'complex' })).toMatchObject({
        route: 'cloud',
        model: 'gpt-4o-mini',
      });
      expect(router.resolveTarget({ task: 'escalated' }).route).toBe('cloud');
    });

    it('gracefully falls back to local in hybrid mode when no cloud API key is set', () => {
      const guard = new ZeroLeakGuard('hybrid');
      const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });

      expect(router.resolveTarget({ task: 'complex' }).route).toBe('local');
    });

    it('throws clearly in cloud mode when API key is missing or profile is disabled', () => {
      const guard = new ZeroLeakGuard('cloud');
      const noKeyRouter = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });
      expect(() => noKeyRouter.resolveTarget()).toThrow(/OPENAI_API_KEY/);

      const disabledRouter = new ModelRouter({
        config: TEST_CONFIG,
        guard,
        env: { GEMINI_API_KEY: 'test' },
      });
      expect(() => disabledRouter.resolveTarget({ cloudProfile: 'disabled-cloud' })).toThrow(
        /disabled/,
      );
    });

    it('supports AGAM_LOCAL_BASE_URL env override and per-run localProviderOverride', () => {
      const guard = new ZeroLeakGuard('zero_leak');
      const router = new ModelRouter({
        config: TEST_CONFIG,
        guard,
        env: { AGAM_LOCAL_BASE_URL: 'http://localhost:9999/v1', AGAM_LOCAL_MODEL: 'env-model' },
      });

      expect(router.resolveTarget()).toMatchObject({
        baseUrl: 'http://localhost:9999/v1',
        model: 'env-model',
      });

      expect(
        router.resolveTarget({
          localProviderOverride: { baseUrl: 'http://127.0.0.1:1235/v1', model: 'ui-model' },
        }),
      ).toMatchObject({
        baseUrl: 'http://127.0.0.1:1235/v1',
        model: 'ui-model',
      });
    });
  });

  describe('streaming adapters', () => {
    it('streams chat_completions token deltas and stitches chunked tool calls', async () => {
      const mockFetch = vi.fn(async () =>
        makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Checking "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"files..."}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"local-docs__list","arguments":"{\\"dir\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\".\\"}"}}]}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}\n\n',
          'data: [DONE]\n\n',
        ]),
      );

      const guard = new ZeroLeakGuard('zero_leak', mockFetch);
      const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });

      const tokens: string[] = [];
      let result: ModelTurnResult | undefined;

      for await (const chunk of router.streamTurn({
        messages: [{ role: 'user', content: 'List my files' }],
      })) {
        if (chunk.type === 'token') tokens.push(chunk.text);
        else result = chunk.result;
      }

      expect(tokens.join('')).toBe('Checking files...');
      expect(result).toMatchObject({
        route: 'local',
        model: 'qwen3-8b',
        content: 'Checking files...',
        toolCalls: [
          {
            id: 'call_1',
            name: 'local-docs__list',
            argumentsJson: '{"dir":"."}',
          },
        ],
        usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
        estimatedCostUsd: 0,
      });
      expect(guard.externalBytesSent).toBe(0);
    });

    it('streams LM Studio /v1/responses API events and tool calls', async () => {
      const mockFetch = vi.fn(async () =>
        makeSseResponse([
          'data: {"type":"response.output_text.delta","delta":"Summary: "}\n\n',
          'data: {"type":"response.output_text.delta","delta":"done"}\n\n',
          'data: {"type":"response.output_item.added","item":{"id":"fc_1","call_id":"call_r1","type":"function_call","name":"local-docs__read","arguments":""}}\n\n',
          'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"path\\":\\"a.md\\"}"}\n\n',
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":80,"output_tokens":20,"total_tokens":100}}}\n\n',
        ]),
      );

      const guard = new ZeroLeakGuard('zero_leak', mockFetch);
      const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });

      const tokens: string[] = [];
      let result: ModelTurnResult | undefined;

      for await (const chunk of router.streamTurn({
        localProfile: 'lm-studio-responses',
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Read a.md' },
        ],
      })) {
        if (chunk.type === 'token') tokens.push(chunk.text);
        else result = chunk.result;
      }

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:1235/v1/responses',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(tokens.join('')).toBe('Summary: done');
      expect(result?.toolCalls).toEqual([
        { id: 'call_r1', name: 'local-docs__read', argumentsJson: '{"path":"a.md"}' },
      ]);
      expect(result?.usage).toEqual({ inputTokens: 80, outputTokens: 20, totalTokens: 100 });
    });

    it('serializes assistant tool-call history with non-null content and valid JSON arguments for LM Studio', async () => {
      let sentBody: { messages?: Array<Record<string, unknown>> } = {};
      const mockFetch = vi.fn(async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as typeof sentBody;
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'It is 10:56 AM.' } }],
            usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const guard = new ZeroLeakGuard('zero_leak', mockFetch);
      const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });

      for await (const _ of router.streamTurn({
        messages: [
          { role: 'user', content: 'What time is it?' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: '296158026', name: 'system__get_local_time', argumentsJson: '' }],
          },
          {
            role: 'tool',
            toolCallId: '296158026',
            toolName: 'system__get_local_time',
            content: '{"local":"10:56 AM"}',
          },
        ],
      })) {
        // drain
      }

      expect(sentBody.messages?.[1]).toEqual({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: '296158026',
            type: 'function',
            function: { name: 'system__get_local_time', arguments: '{}' },
          },
        ],
      });
      expect(sentBody.messages?.[2]).toEqual({
        role: 'tool',
        tool_call_id: '296158026',
        content: '{"local":"10:56 AM"}',
      });
    });

    it('blocks a misconfigured non-loopback local override in zero_leak mode via ZeroLeakGuard', async () => {
      const mockFetch = vi.fn(async () => new Response('never-called'));
      const guard = new ZeroLeakGuard('zero_leak', mockFetch);
      const router = new ModelRouter({ config: TEST_CONFIG, guard, env: {} });

      const consume = async () => {
        for await (const _ of router.streamTurn({
          messages: [{ role: 'user', content: 'private doc' }],
          localProviderOverride: { baseUrl: 'https://api.openai.com/v1' },
        })) {
          // should throw before yielding
        }
      };

      await expect(consume()).rejects.toThrow(ZeroLeakViolationError);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(guard.externalBytesSent).toBe(0);
    });
  });
});
