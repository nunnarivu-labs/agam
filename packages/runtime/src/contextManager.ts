import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ChatMessage, ContextConfig, RuntimeEvent } from '@agam/shared';
import type { AgentRunState } from './agentRunner.js';
import type { ModelRouter } from './modelRouter.js';

export interface ContextManagerOptions {
  config: ContextConfig;
  /** Directory for oversized tool output spillover logs (defaults to ".agam/tmp") */
  spilloverDir?: string;
  /** Optional ModelRouter used to summarize older turns via routine (local) model */
  router?: ModelRouter;
  /** Preview character limit kept inline after spilling to disk (default: 1200) */
  previewChars?: number;
}

export function estimateMessageTokens(message: ChatMessage): number {
  let chars = message.content.length + 16;
  if (message.role === 'assistant' && message.toolCalls) {
    for (const tc of message.toolCalls) {
      chars += tc.name.length + tc.argumentsJson.length + 12;
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
}

function sanitizeFileSegment(callId: string): string {
  return callId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'tool';
}

function fallbackDeterministicSummary(messages: readonly ChatMessage[]): string {
  const lines = messages.map((msg) => {
    const snippet = msg.content.replace(/\s+/g, ' ').trim().slice(0, 180);
    if (msg.role === 'tool') {
      return `- [tool ${msg.toolName}]: ${snippet}`;
    }
    return `- [${msg.role}]: ${snippet}`;
  });
  return lines.join('\n').slice(0, 1600);
}

/**
 * Finds a safe split index so we keep the last `preserveRecentTurns` user turns
 * without ever splitting an assistant tool_call from its subsequent tool result(s).
 */
function findSafeRecentStartIndex(
  nonSystemMessages: readonly ChatMessage[],
  preserveRecentTurns: number,
): number {
  let userTurnsSeen = 0;
  for (let i = nonSystemMessages.length - 1; i >= 0; i -= 1) {
    if (nonSystemMessages[i]?.role === 'user') {
      userTurnsSeen += 1;
      if (userTurnsSeen >= preserveRecentTurns) {
        return i;
      }
    }
  }
  return 0;
}

/**
 * Cache-Aware Context Manager.
 *
 * 1. Preserves byte-for-byte static prefixes (system prompt + append-only history) until threshold.
 * 2. Spills oversized tool outputs (> `spilloverThresholdBytes`, default 8 KB) to `.agam/tmp/<callId>.log`.
 * 3. Compacts older middle turns into a structured checkpoint when estimated tokens cross
 *    `maxContextTokens * compactionThresholdRatio`, emitting a `compaction` RuntimeEvent.
 */
export class ContextManager {
  private readonly config: ContextConfig;
  private readonly spilloverDir: string;
  private readonly router?: ModelRouter;
  private readonly previewChars: number;

  constructor(options: ContextManagerOptions) {
    this.config = options.config;
    this.spilloverDir = resolve(options.spilloverDir ?? '.agam/tmp');
    this.router = options.router;
    this.previewChars = options.previewChars ?? 1200;
  }

  /**
   * Writes oversized tool output to `.agam/tmp/<callId>.log` and returns a concise preview + pointer.
   */
  async spillIfOversized(callId: string, serializedOutput: string): Promise<string> {
    const byteLength = Buffer.byteLength(serializedOutput, 'utf-8');
    if (byteLength <= this.config.spilloverThresholdBytes) {
      return serializedOutput;
    }

    const safeName = `${sanitizeFileSegment(callId)}.log`;
    const relativePointer = `.agam/tmp/${safeName}`;
    await mkdir(this.spilloverDir, { recursive: true });
    await writeFile(resolve(this.spilloverDir, safeName), serializedOutput, 'utf-8');

    const preview = serializedOutput.slice(0, this.previewChars);
    return [
      `[Output spilled to disk: ${byteLength} bytes saved to "${relativePointer}". Use local-docs__read_file_chunk on "${relativePointer}" to read more.]`,
      '',
      'Preview:',
      preview,
      serializedOutput.length > this.previewChars ? '…(truncated)' : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Checks token count before an LLM step. When above threshold, summarizes older turns while
   * keeping system prompt and recent turns verbatim, returning a `compaction` RuntimeEvent.
   */
  async compactIfNeeded(state: AgentRunState): Promise<RuntimeEvent | void> {
    const threshold = Math.floor(
      this.config.maxContextTokens * this.config.compactionThresholdRatio,
    );
    const tokensBefore = estimateMessagesTokens(state.messages);
    if (tokensBefore < threshold) {
      return undefined;
    }

    const systemMessages = state.messages.filter((m) => m.role === 'system');
    const nonSystem = state.messages.filter((m) => m.role !== 'system');
    const splitIdx = findSafeRecentStartIndex(nonSystem, this.config.preserveRecentTurns);

    // Nothing older than the preserved window to compact
    if (splitIdx <= 0) {
      return undefined;
    }

    const olderMessages = nonSystem.slice(0, splitIdx);
    const recentMessages = nonSystem.slice(splitIdx);
    const summaryText = await this.summarizeMessages(olderMessages);

    const checkpointMessage: ChatMessage = {
      role: 'user',
      content: `[Compacted Context Checkpoint — ${olderMessages.length} earlier messages summarized]\n${summaryText}`,
    };

    const nextMessages: ChatMessage[] = [
      ...systemMessages,
      checkpointMessage,
      ...recentMessages,
    ];
    const tokensAfter = estimateMessagesTokens(nextMessages);

    // Only replace if compaction actually reduced context size
    if (tokensAfter >= tokensBefore) {
      return undefined;
    }

    state.messages = nextMessages;

    return {
      type: 'compaction',
      step: state.step + 1,
      tokensBefore,
      tokensAfter,
    };
  }

  private async summarizeMessages(messages: readonly ChatMessage[]): Promise<string> {
    if (!this.router) {
      return fallbackDeterministicSummary(messages);
    }

    const transcript = messages
      .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 800)}`)
      .join('\n');

    try {
      let summary = '';
      for await (const chunk of this.router.streamTurn({
        task: 'routine',
        messages: [
          {
            role: 'system',
            content:
              'Summarize the earlier conversation turns into concise bullet points preserving key facts, file paths, decisions, and tool findings. Output only the bullet points.',
          },
          {
            role: 'user',
            content: transcript,
          },
        ],
      })) {
        if (chunk.type === 'token') summary += chunk.text;
      }
      return summary.trim() || fallbackDeterministicSummary(messages);
    } catch {
      return fallbackDeterministicSummary(messages);
    }
  }

  /**
   * Returns ready-to-spread AgentRunner hooks (`onBeforeStep`, `onAfterToolResult`).
   */
  createRunnerHooks() {
    return {
      onBeforeStep: (state: AgentRunState) => this.compactIfNeeded(state),
      onAfterToolResult: (callId: string, serialized: string) =>
        this.spillIfOversized(callId, serialized),
    };
  }
}
