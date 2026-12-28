/**
 * Core framework-free TypeScript contracts shared across all Agam packages.
 * IMPORTANT: Never import Node-only modules here — @agam/web imports this package directly.
 */

export interface RunBudget {
  maxSteps: number;
  maxInputTokens: number;
  maxCostUsd: number;
  toolTimeoutMs: number;
}

export type PrivacyMode = 'zero_leak' | 'hybrid' | 'cloud';

export type ModelRoute = 'local' | 'cloud';

export type ToolSafety = 'read_only' | 'mutating';

export type ToolLocality = 'local_only' | 'network';

export type LocalProviderPreset = 'lm_studio' | 'ollama' | 'custom';

export type OpenAiApiMode = 'chat_completions' | 'responses';

export interface LocalProviderConfig {
  label?: string;
  preset: LocalProviderPreset;
  baseUrl: string;
  apiMode: OpenAiApiMode;
  model: string;
  apiKey?: string;
}

export interface CloudProviderConfig {
  label?: string;
  enabled: boolean;
  provider: 'openai' | 'anthropic_compat' | 'gemini_compat' | 'custom';
  baseUrl: string;
  apiMode: OpenAiApiMode;
  model: string;
  apiKeyEnvVar: string;
  /** Optional USD pricing per 1M tokens for budget tracking */
  inputCostPer1MTokensUsd?: number;
  outputCostPer1MTokensUsd?: number;
}

export interface ContextConfig {
  maxContextTokens: number;
  compactionThresholdRatio: number;
  preserveRecentTurns: number;
  spilloverThresholdBytes: number;
}

export interface AgamConfig {
  defaultPrivacyMode: PrivacyMode;
  workspaceDir: string;
  defaultLocalProfile: string;
  defaultCloudProfile?: string;
  localProfiles: Record<string, LocalProviderConfig>;
  cloudProfiles: Record<string, CloudProviderConfig>;
  context: ContextConfig;
  defaultBudget: RunBudget;
}

export interface McpStdioServerConfig {
  id: string;
  description?: string;
  transport: 'stdio';
  locality: ToolLocality;
  enabled: boolean;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  toolSafetyOverrides?: Record<string, ToolSafety>;
}

export interface McpStreamableHttpServerConfig {
  id: string;
  description?: string;
  transport: 'streamable_http';
  locality: ToolLocality;
  enabled: boolean;
  url: string;
  headers?: Record<string, string>;
  toolSafetyOverrides?: Record<string, ToolSafety>;
}

export type McpServerConfig = McpStdioServerConfig | McpStreamableHttpServerConfig;

export interface McpConfig {
  servers: McpServerConfig[];
}

export interface ToolDescriptor {
  /** Fully qualified name used in LLM tool calls (e.g. "local-docs__extract_pdf_text") */
  qualifiedName: string;
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  safety: ToolSafety;
  locality: ToolLocality;
}

export interface MrtrElicitationPayload {
  inputRequests: Record<string, unknown>;
  requestState?: string;
}

export type RunEndReason = 'completed' | 'max_steps' | 'budget_exceeded' | 'aborted';

export type RuntimeEvent =
  | {
      type: 'step_start';
      step: number;
      model: string;
      route: ModelRoute;
    }
  | {
      type: 'token_delta';
      step: number;
      text: string;
    }
  | {
      type: 'tool_call';
      step: number;
      callId: string;
      server: string;
      name: string;
      args: unknown;
    }
  | {
      type: 'approval_required';
      step: number;
      callId: string;
      server: string;
      name: string;
      args: unknown;
      /** Present when paused due to an MCP v2 Multi Round-Trip Request (InputRequiredResult) */
      mrtr?: MrtrElicitationPayload;
    }
  | {
      type: 'tool_result';
      step: number;
      callId: string;
      ok: boolean;
      durationMs: number;
      output: unknown;
    }
  | {
      type: 'compaction';
      step: number;
      tokensBefore: number;
      tokensAfter: number;
    }
  | {
      type: 'run_end';
      reason: RunEndReason;
      totalTokens: number;
      externalBytesSent: number;
    };

export interface ToolCallMessagePart {
  id: string;
  name: string;
  argumentsJson: string;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: ToolCallMessagePart[];
    }
  | {
      role: 'tool';
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
    };

export interface McpServerRuntimeStatus {
  id: string;
  description?: string;
  transport: 'stdio' | 'streamable_http';
  locality: ToolLocality;
  connected: boolean;
  blockedByZeroLeak: boolean;
  toolCount: number;
  error?: string;
}
