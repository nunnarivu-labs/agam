import type {
  AgamConfig,
  ChatMessage,
  CloudProviderConfig,
  LocalProviderConfig,
  ModelRoute,
  OpenAiApiMode,
  ToolCallMessagePart,
  ToolDescriptor,
} from '@agam/shared';
import type { ZeroLeakGuard } from './zeroLeakGuard.js';

export type RoutingTask = 'routine' | 'complex' | 'escalated';

export interface ResolvedModelTarget {
  route: ModelRoute;
  profileId: string;
  baseUrl: string;
  apiMode: OpenAiApiMode;
  model: string;
  apiKey?: string;
  inputCostPer1MTokensUsd: number;
  outputCostPer1MTokensUsd: number;
}

export interface ModelTurnRequest {
  messages: ChatMessage[];
  tools?: ToolDescriptor[];
  task?: RoutingTask;
  localProfile?: string;
  cloudProfile?: string;
  localProviderOverride?: Partial<LocalProviderConfig>;
  signal?: AbortSignal;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ModelTurnResult {
  route: ModelRoute;
  profileId: string;
  model: string;
  content: string;
  toolCalls: ToolCallMessagePart[];
  usage: TokenUsage;
  estimatedCostUsd: number;
  durationMs: number;
}

export type ModelStreamChunk =
  | { type: 'token'; text: string }
  | { type: 'done'; result: ModelTurnResult };

export interface ModelRouterOptions {
  config: AgamConfig;
  guard: ZeroLeakGuard;
  /** Injectable environment map for reading BYOK API keys & overrides (defaults to process.env) */
  env?: Record<string, string | undefined>;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function estimateTokensFromChars(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}

function calculateCostUsd(
  usage: TokenUsage,
  inputCostPer1M: number,
  outputCostPer1M: number,
): number {
  return (
    (usage.inputTokens / 1_000_000) * inputCostPer1M +
    (usage.outputTokens / 1_000_000) * outputCostPer1M
  );
}

/**
 * Converts Agam's ChatMessage[] into OpenAI Chat Completions wire format.
 */
function toChatCompletionsMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((msg) => {
    if (msg.role === 'assistant') {
      const payload: Record<string, unknown> = {
        role: 'assistant',
        content: msg.content ?? '',
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        payload.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.argumentsJson.trim() || '{}',
          },
        }));
      }
      return payload;
    }
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      };
    }
    return { role: msg.role, content: msg.content };
  });
}

/**
 * Converts Agam's ChatMessage[] into OpenAI Responses API input items.
 */
function toResponsesInput(messages: ChatMessage[]): { instructions?: string; input: unknown[] } {
  const systemParts: string[] = [];
  const input: unknown[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemParts.push(msg.content);
    } else if (msg.role === 'user') {
      input.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant') {
      if (msg.content) {
        input.push({ role: 'assistant', content: msg.content });
      }
      for (const tc of msg.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.argumentsJson,
        });
      }
    } else if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output: msg.content,
      });
    }
  }

  return {
    instructions: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    input,
  };
}

/**
 * Reads an SSE byte stream and yields parsed JSON payloads for each `data:` event.
 */
async function* readSseJsonEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        yield JSON.parse(data);
      }
    }

    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const data = tail.slice(5).trim();
      if (data && data !== '[DONE]') {
        yield JSON.parse(data);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Unified OpenAI-compatible Model Router for local (LM Studio / Ollama) and cloud BYOK models.
 * All HTTP traffic passes strictly through `ZeroLeakGuard.guardedFetch`.
 */
export class ModelRouter {
  private readonly config: AgamConfig;
  private readonly guard: ZeroLeakGuard;
  private readonly env: Record<string, string | undefined>;

  constructor(options: ModelRouterOptions) {
    this.config = options.config;
    this.guard = options.guard;
    this.env = options.env ?? process.env;
  }

  /**
   * Decides whether to route to a local or cloud model based on privacyMode and task complexity.
   */
  resolveTarget(req: Pick<ModelTurnRequest, 'task' | 'localProfile' | 'cloudProfile' | 'localProviderOverride'> = {}): ResolvedModelTarget {
    const mode = this.guard.privacyMode;
    const task = req.task ?? 'routine';

    if (mode === 'zero_leak') {
      return this.resolveLocalTarget(req.localProfile, req.localProviderOverride);
    }

    if (mode === 'cloud') {
      return this.resolveCloudTarget(req.cloudProfile, true)!;
    }

    // Hybrid mode: routine tasks stay local; complex or escalated steps use cloud if enabled & keyed.
    if (task === 'complex' || task === 'escalated') {
      const cloudTarget = this.resolveCloudTarget(req.cloudProfile, false);
      if (cloudTarget) return cloudTarget;
    }

    return this.resolveLocalTarget(req.localProfile, req.localProviderOverride);
  }

  private resolveLocalTarget(
    profileId?: string,
    override?: Partial<LocalProviderConfig>,
  ): ResolvedModelTarget {
    const id = profileId ?? this.config.defaultLocalProfile;
    const profile = this.config.localProfiles[id];
    if (!profile) {
      throw new Error(`Unknown local model profile "${id}".`);
    }

    const baseUrl = override?.baseUrl ?? this.env.AGAM_LOCAL_BASE_URL ?? profile.baseUrl;
    const model = override?.model ?? this.env.AGAM_LOCAL_MODEL ?? profile.model;
    const apiMode = override?.apiMode ?? profile.apiMode;
    const apiKey = override?.apiKey ?? profile.apiKey;

    return {
      route: 'local',
      profileId: id,
      baseUrl: trimTrailingSlash(baseUrl),
      apiMode,
      model,
      apiKey,
      inputCostPer1MTokensUsd: 0,
      outputCostPer1MTokensUsd: 0,
    };
  }

  private resolveCloudTarget(
    profileId: string | undefined,
    required: boolean,
  ): ResolvedModelTarget | undefined {
    const id = profileId ?? this.config.defaultCloudProfile;
    if (!id) {
      if (required) throw new Error('No cloud model profile configured.');
      return undefined;
    }

    const profile: CloudProviderConfig | undefined = this.config.cloudProfiles[id];
    if (!profile) {
      if (required) throw new Error(`Unknown cloud model profile "${id}".`);
      return undefined;
    }

    if (!profile.enabled) {
      if (required) {
        throw new Error(`Cloud model profile "${id}" is disabled in agam.config.json.`);
      }
      return undefined;
    }

    const apiKey = this.env[profile.apiKeyEnvVar];
    if (!apiKey) {
      if (required) {
        throw new Error(
          `Missing API key for cloud profile "${id}". Set environment variable ${profile.apiKeyEnvVar}.`,
        );
      }
      return undefined;
    }

    return {
      route: 'cloud',
      profileId: id,
      baseUrl: trimTrailingSlash(profile.baseUrl),
      apiMode: profile.apiMode,
      model: profile.model,
      apiKey,
      inputCostPer1MTokensUsd: profile.inputCostPer1MTokensUsd ?? 0,
      outputCostPer1MTokensUsd: profile.outputCostPer1MTokensUsd ?? 0,
    };
  }

  /**
   * Streams one LLM turn, yielding token deltas and a final normalized ModelTurnResult.
   */
  async *streamTurn(req: ModelTurnRequest): AsyncGenerator<ModelStreamChunk> {
    const target = this.resolveTarget(req);
    const startedAt = Date.now();

    const endpoint =
      target.apiMode === 'responses'
        ? `${target.baseUrl}/responses`
        : `${target.baseUrl}/chat/completions`;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (target.apiKey) {
      headers.authorization = `Bearer ${target.apiKey}`;
    }

    const payload =
      target.apiMode === 'responses'
        ? this.buildResponsesPayload(target.model, req.messages, req.tools)
        : this.buildChatCompletionsPayload(target, req.messages, req.tools);

    const response = await this.guard.guardedFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: req.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `LLM request failed (${response.status} ${response.statusText}) at ${endpoint}: ${errorText.slice(0, 300)}`,
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    const isJson = contentType.includes('application/json') && !contentType.includes('text/event-stream');

    let content = '';
    const toolCalls: ToolCallMessagePart[] = [];
    let usage: TokenUsage | undefined;

    if (isJson || !response.body) {
      const data = (await response.json()) as Record<string, unknown>;
      const parsed =
        target.apiMode === 'responses'
          ? this.parseNonStreamingResponses(data)
          : this.parseNonStreamingChatCompletions(data);
      content = parsed.content;
      toolCalls.push(...parsed.toolCalls);
      usage = parsed.usage;
      if (content) {
        yield { type: 'token', text: content };
      }
    } else if (target.apiMode === 'responses') {
      const callMap = new Map<string, ToolCallMessagePart>();
      for await (const event of readSseJsonEvents(response.body)) {
        const ev = event as Record<string, unknown>;
        const evType = ev.type;

        if (evType === 'response.output_text.delta' && typeof ev.delta === 'string') {
          content += ev.delta;
          yield { type: 'token', text: ev.delta };
        } else if (evType === 'response.output_item.added') {
          const item = ev.item as Record<string, unknown> | undefined;
          if (item?.type === 'function_call') {
            const key = String(item.id ?? item.call_id ?? callMap.size);
            callMap.set(key, {
              id: String(item.call_id ?? item.id ?? `call_${callMap.size}`),
              name: String(item.name ?? ''),
              argumentsJson: typeof item.arguments === 'string' ? item.arguments : '',
            });
          }
        } else if (evType === 'response.function_call_arguments.delta' && typeof ev.delta === 'string') {
          const key = String(ev.item_id ?? '');
          const existing = callMap.get(key);
          if (existing) existing.argumentsJson += ev.delta;
        } else if (evType === 'response.output_item.done') {
          const item = ev.item as Record<string, unknown> | undefined;
          if (item?.type === 'function_call') {
            const key = String(item.id ?? item.call_id ?? '');
            callMap.set(key, {
              id: String(item.call_id ?? item.id ?? `call_${callMap.size}`),
              name: String(item.name ?? ''),
              argumentsJson: typeof item.arguments === 'string' ? item.arguments : '{}',
            });
          }
        } else if (evType === 'response.completed') {
          const resp = ev.response as Record<string, unknown> | undefined;
          usage = this.extractUsage(resp?.usage);
        }
      }
      toolCalls.push(...callMap.values());
    } else {
      const partialCalls = new Map<number, ToolCallMessagePart>();
      for await (const event of readSseJsonEvents(response.body)) {
        const chunk = event as {
          choices?: Array<{
            delta?: {
              content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
          usage?: unknown;
        };

        if (chunk.usage) {
          usage = this.extractUsage(chunk.usage);
        }

        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          content += delta.content;
          yield { type: 'token', text: delta.content };
        }

        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const existing = partialCalls.get(idx) ?? {
            id: tc.id ?? `call_${idx}`,
            name: '',
            argumentsJson: '',
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.argumentsJson += tc.function.arguments;
          partialCalls.set(idx, existing);
        }
      }

      const ordered = [...partialCalls.entries()].sort(([a], [b]) => a - b);
      for (const [, call] of ordered) {
        toolCalls.push(call);
      }
    }

    // Fallback token estimate when a local server does not return usage counts
    const finalUsage: TokenUsage = usage ?? {
      inputTokens: estimateTokensFromChars(JSON.stringify(req.messages).length),
      outputTokens: estimateTokensFromChars(
        content.length + toolCalls.reduce((sum, tc) => sum + tc.argumentsJson.length, 0),
      ),
      totalTokens: 0,
    };
    if (finalUsage.totalTokens === 0) {
      finalUsage.totalTokens = finalUsage.inputTokens + finalUsage.outputTokens;
    }

    const result: ModelTurnResult = {
      route: target.route,
      profileId: target.profileId,
      model: target.model,
      content,
      toolCalls,
      usage: finalUsage,
      estimatedCostUsd: calculateCostUsd(
        finalUsage,
        target.inputCostPer1MTokensUsd,
        target.outputCostPer1MTokensUsd,
      ),
      durationMs: Date.now() - startedAt,
    };

    yield { type: 'done', result };
  }

  private buildChatCompletionsPayload(
    target: ResolvedModelTarget,
    messages: ChatMessage[],
    tools?: ToolDescriptor[],
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: target.model,
      messages: toChatCompletionsMessages(messages),
      stream: true,
    };

    if (target.route === 'cloud') {
      body.stream_options = { include_usage: true };
    }

    if (tools && tools.length > 0) {
      body.tools = tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.qualifiedName,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
    }

    return body;
  }

  private buildResponsesPayload(
    model: string,
    messages: ChatMessage[],
    tools?: ToolDescriptor[],
  ): Record<string, unknown> {
    const { instructions, input } = toResponsesInput(messages);
    const body: Record<string, unknown> = {
      model,
      input,
      stream: true,
    };
    if (instructions) body.instructions = instructions;
    if (tools && tools.length > 0) {
      body.tools = tools.map((tool) => ({
        type: 'function',
        name: tool.qualifiedName,
        description: tool.description,
        parameters: tool.inputSchema,
      }));
    }
    return body;
  }

  private extractUsage(raw: unknown): TokenUsage | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const u = raw as Record<string, unknown>;
    const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
    const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0);
    const totalTokens = Number(u.total_tokens ?? inputTokens + outputTokens);
    if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return undefined;
    return { inputTokens, outputTokens, totalTokens };
  }

  private parseNonStreamingChatCompletions(data: Record<string, unknown>): {
    content: string;
    toolCalls: ToolCallMessagePart[];
    usage?: TokenUsage;
  } {
    const choice = (data.choices as Array<Record<string, unknown>> | undefined)?.[0];
    const message = choice?.message as Record<string, unknown> | undefined;
    const content = typeof message?.content === 'string' ? message.content : '';
    const rawCalls = (message?.tool_calls as Array<Record<string, unknown>> | undefined) ?? [];
    const toolCalls: ToolCallMessagePart[] = rawCalls.map((tc, i) => {
      const fn = tc.function as Record<string, unknown> | undefined;
      return {
        id: String(tc.id ?? `call_${i}`),
        name: String(fn?.name ?? ''),
        argumentsJson: typeof fn?.arguments === 'string' ? fn.arguments : '{}',
      };
    });
    return { content, toolCalls, usage: this.extractUsage(data.usage) };
  }

  private parseNonStreamingResponses(data: Record<string, unknown>): {
    content: string;
    toolCalls: ToolCallMessagePart[];
    usage?: TokenUsage;
  } {
    const output = (data.output as Array<Record<string, unknown>> | undefined) ?? [];
    let content = typeof data.output_text === 'string' ? data.output_text : '';
    const toolCalls: ToolCallMessagePart[] = [];

    for (const item of output) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content as Array<Record<string, unknown>>) {
          if (part.type === 'output_text' && typeof part.text === 'string' && !data.output_text) {
            content += part.text;
          }
        }
      } else if (item.type === 'function_call') {
        toolCalls.push({
          id: String(item.call_id ?? item.id ?? `call_${toolCalls.length}`),
          name: String(item.name ?? ''),
          argumentsJson: typeof item.arguments === 'string' ? item.arguments : '{}',
        });
      }
    }

    return { content, toolCalls, usage: this.extractUsage(data.usage) };
  }
}
