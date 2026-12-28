import { z } from 'zod';
import type {
  AgamConfig,
  McpConfig,
  PrivacyMode,
  RunBudget,
  RuntimeEvent,
  ToolLocality,
  ToolSafety,
} from './types.js';

export const PrivacyModeSchema = z.enum(['zero_leak', 'hybrid', 'cloud']) satisfies z.ZodType<PrivacyMode>;

export const ModelRouteSchema = z.enum(['local', 'cloud']);

export const ToolSafetySchema = z.enum(['read_only', 'mutating']) satisfies z.ZodType<ToolSafety>;

export const ToolLocalitySchema = z.enum(['local_only', 'network']) satisfies z.ZodType<ToolLocality>;

export const LocalProviderPresetSchema = z.enum(['lm_studio', 'ollama', 'custom']);

export const OpenAiApiModeSchema = z.enum(['chat_completions', 'responses']);

export const HttpUrlSchema = z.url().refine(
  (value) => value.startsWith('http://') || value.startsWith('https://'),
  { message: 'URL must use http:// or https:// protocol' },
);

export const RunBudgetSchema = z.object({
  maxSteps: z.int().positive().max(100),
  maxInputTokens: z.int().positive(),
  maxCostUsd: z.number().nonnegative(),
  toolTimeoutMs: z.int().positive().max(300_000),
}) satisfies z.ZodType<RunBudget>;

export const LocalProviderConfigSchema = z.object({
  label: z.string().min(1).optional(),
  preset: LocalProviderPresetSchema.default('lm_studio'),
  baseUrl: HttpUrlSchema,
  apiMode: OpenAiApiModeSchema.default('chat_completions'),
  model: z.string().min(1),
  apiKey: z.string().min(1).optional(),
});

export const CloudProviderConfigSchema = z.object({
  label: z.string().min(1).optional(),
  enabled: z.boolean().default(false),
  provider: z.enum(['openai', 'anthropic_compat', 'gemini_compat', 'custom']).default('openai'),
  baseUrl: HttpUrlSchema,
  apiMode: OpenAiApiModeSchema.default('chat_completions'),
  model: z.string().min(1),
  apiKeyEnvVar: z.string().min(1).default('OPENAI_API_KEY'),
  inputCostPer1MTokensUsd: z.number().nonnegative().optional(),
  outputCostPer1MTokensUsd: z.number().nonnegative().optional(),
});

export const ContextConfigSchema = z.object({
  maxContextTokens: z.int().min(1024),
  compactionThresholdRatio: z.number().gt(0).lte(0.95),
  preserveRecentTurns: z.int().positive(),
  spilloverThresholdBytes: z.int().positive(),
});

const ProfileIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/i, 'Profile ID must be alphanumeric with hyphens/underscores');

export const AgamConfigSchema = z
  .object({
    defaultPrivacyMode: PrivacyModeSchema.default('zero_leak'),
    workspaceDir: z.string().min(1).default('./workspace'),
    defaultLocalProfile: ProfileIdSchema,
    defaultCloudProfile: ProfileIdSchema.optional(),
    localProfiles: z.record(ProfileIdSchema, LocalProviderConfigSchema).refine(
      (profiles) => Object.keys(profiles).length > 0,
      { message: 'At least one local model profile must be configured' },
    ),
    cloudProfiles: z.record(ProfileIdSchema, CloudProviderConfigSchema).default({}),
    context: ContextConfigSchema,
    defaultBudget: RunBudgetSchema,
  })
  .superRefine((config, ctx) => {
    if (!(config.defaultLocalProfile in config.localProfiles)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultLocalProfile'],
        message: `defaultLocalProfile "${config.defaultLocalProfile}" does not exist in localProfiles`,
      });
    }
    if (
      config.defaultCloudProfile !== undefined &&
      !(config.defaultCloudProfile in config.cloudProfiles)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultCloudProfile'],
        message: `defaultCloudProfile "${config.defaultCloudProfile}" does not exist in cloudProfiles`,
      });
    }
  }) satisfies z.ZodType<AgamConfig>;

const McpServerBaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/i, 'Server ID must be alphanumeric with hyphens/underscores'),
  description: z.string().optional(),
  locality: ToolLocalitySchema,
  enabled: z.boolean().default(true),
  toolSafetyOverrides: z.record(z.string(), ToolSafetySchema).optional(),
});

export const McpStdioServerConfigSchema = McpServerBaseSchema.extend({
  transport: z.literal('stdio'),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
});

export const McpStreamableHttpServerConfigSchema = McpServerBaseSchema.extend({
  transport: z.literal('streamable_http'),
  url: HttpUrlSchema,
  headers: z.record(z.string(), z.string()).optional(),
});

export const McpServerConfigSchema = z.discriminatedUnion('transport', [
  McpStdioServerConfigSchema,
  McpStreamableHttpServerConfigSchema,
]);

export const McpConfigSchema = z.object({
  servers: z.array(McpServerConfigSchema),
}) satisfies z.ZodType<McpConfig>;

export const MrtrElicitationPayloadSchema = z.object({
  inputRequests: z.record(z.string(), z.unknown()),
  requestState: z.string().optional(),
});

export const RuntimeEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('step_start'),
    step: z.int().positive(),
    model: z.string().min(1),
    route: ModelRouteSchema,
  }),
  z.object({
    type: z.literal('token_delta'),
    step: z.int().positive(),
    text: z.string(),
  }),
  z.object({
    type: z.literal('tool_call'),
    step: z.int().positive(),
    callId: z.string().min(1),
    server: z.string().min(1),
    name: z.string().min(1),
    args: z.unknown(),
  }),
  z.object({
    type: z.literal('approval_required'),
    step: z.int().positive(),
    callId: z.string().min(1),
    server: z.string().min(1),
    name: z.string().min(1),
    args: z.unknown(),
    mrtr: MrtrElicitationPayloadSchema.optional(),
  }),
  z.object({
    type: z.literal('tool_result'),
    step: z.int().positive(),
    callId: z.string().min(1),
    ok: z.boolean(),
    durationMs: z.number().nonnegative(),
    output: z.unknown(),
  }),
  z.object({
    type: z.literal('compaction'),
    step: z.int().positive(),
    tokensBefore: z.int().nonnegative(),
    tokensAfter: z.int().nonnegative(),
  }),
  z.object({
    type: z.literal('run_end'),
    reason: z.enum(['completed', 'max_steps', 'budget_exceeded', 'aborted']),
    totalTokens: z.int().nonnegative(),
    externalBytesSent: z.int().nonnegative(),
  }),
]) satisfies z.ZodType<RuntimeEvent>;

// API request schemas shared between @agam/server and @agam/web

export const CreateSessionRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  privacyMode: PrivacyModeSchema.default('zero_leak'),
});

export const StartRunRequestSchema = z.object({
  sessionId: z.string().min(1),
  prompt: z.string().min(1),
  privacyMode: PrivacyModeSchema.optional(),
  budget: RunBudgetSchema.partial().optional(),
  localProfile: ProfileIdSchema.optional(),
  cloudProfile: ProfileIdSchema.optional(),
  localProviderOverride: LocalProviderConfigSchema.partial().optional(),
});

export const ApproveToolRequestSchema = z.object({
  callId: z.string().min(1),
  approved: z.boolean(),
  reason: z.string().optional(),
  /** Optional MRTR elicitation responses when resuming an InputRequiredResult */
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});
