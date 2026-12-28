import type {
  RegisteredTool,
  ToolArgValidationResult,
  ToolDescriptor,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolExecutor,
} from '@agam/shared';

export type {
  RegisteredTool,
  ToolArgValidationResult,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolExecutor,
};

/**
 * Minimal structural type compatible with any Zod v4 schema (`schema.safeParse`).
 */
export interface SafeParseLike {
  safeParse(data: unknown):
    | { success: true; data: unknown }
    | { success: false; error: { message?: string; issues?: Array<{ path: PropertyKey[]; message: string }> } };
}

/**
 * Wraps a Zod schema (or any SafeParseLike validator) into a tool arg validator
 * that produces clear, model-friendly error messages for self-correction.
 */
export function fromSafeParseSchema(schema: SafeParseLike): (rawArgs: unknown) => ToolArgValidationResult {
  return (rawArgs: unknown) => {
    const parsed = schema.safeParse(rawArgs);
    if (parsed.success) {
      return { ok: true, data: parsed.data };
    }
    const issues = parsed.error.issues;
    if (issues && issues.length > 0) {
      const formatted = issues
        .map((issue) => `${issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)'}: ${issue.message}`)
        .join('; ');
      return { ok: false, error: formatted };
    }
    return { ok: false, error: parsed.error.message ?? 'Schema validation failed' };
  };
}

/**
 * Simple in-memory ToolExecutor for unit tests, CLI demos, and built-in tools.
 * Tools are returned in deterministic alphabetical order to preserve LLM KV prefix caches.
 */
export class InMemoryToolRegistry implements ToolExecutor {
  private readonly tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): this {
    this.tools.set(tool.descriptor.qualifiedName, tool);
    return this;
  }

  listTools(): ToolDescriptor[] {
    return [...this.tools.values()]
      .map((t) => t.descriptor)
      .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
  }

  getTool(qualifiedName: string): RegisteredTool | undefined {
    return this.tools.get(qualifiedName);
  }
}
