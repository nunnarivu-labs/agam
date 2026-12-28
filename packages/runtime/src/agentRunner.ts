import type {
  ChatMessage,
  LocalProviderConfig,
  MrtrElicitationPayload,
  RunBudget,
  RuntimeEvent,
  ToolCallMessagePart,
} from '@agam/shared';
import type { ModelRouter, ModelTurnResult } from './modelRouter.js';
import type { RegisteredTool, ToolExecutionResult, ToolExecutor } from './toolRegistry.js';
import type { ZeroLeakGuard } from './zeroLeakGuard.js';

export interface PendingApproval {
  step: number;
  callId: string;
  server: string;
  name: string;
  qualifiedName: string;
  args: unknown;
  remainingToolCalls: ToolCallMessagePart[];
  mrtr?: MrtrElicitationPayload;
}

/**
 * Fully serializable execution state for a run (persisted to SQLite during HITL pauses in Step 8).
 */
export interface AgentRunState {
  messages: ChatMessage[];
  step: number;
  totalTokens: number;
  totalInputTokens: number;
  totalCostUsd: number;
  pendingApproval?: PendingApproval;
}

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  inputResponses?: Record<string, unknown>;
}

export interface AgentRunnerOptions {
  router: ModelRouter;
  guard: ZeroLeakGuard;
  tools: ToolExecutor;
  budget: RunBudget;
  systemPrompt?: string;
  localProfile?: string;
  cloudProfile?: string;
  localProviderOverride?: Partial<LocalProviderConfig>;
  /** Maximum consecutive malformed-argument retries before stopping retries (default: 2) */
  maxValidationRetries?: number;
  signal?: AbortSignal;
  /** Optional hook before each LLM step (used by ContextManager in Step 7 for compaction) */
  onBeforeStep?: (state: AgentRunState) => Promise<RuntimeEvent | void>;
  /** Optional hook after each tool execution (used by ContextManager in Step 7 for disk spillover) */
  onAfterToolResult?: (callId: string, serializedOutput: string) => Promise<string>;
}

const DEFAULT_SYSTEM_PROMPT =
  'You are Agam, a local-first private AI assistant. Use the available tools accurately to inspect files and answer user requests concisely. If a tool returns a validation error, fix the arguments and retry.';

function serializeToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Tool execution timed out after ${timeoutMs}ms`));
      reject(new Error(`Tool execution timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

export function createInitialRunState(systemPrompt = DEFAULT_SYSTEM_PROMPT): AgentRunState {
  return {
    messages: [{ role: 'system', content: systemPrompt }],
    step: 0,
    totalTokens: 0,
    totalInputTokens: 0,
    totalCostUsd: 0,
  };
}

/**
 * Transparent, event-emitting TypeScript Agent Harness (`AsyncGenerator<RuntimeEvent>`).
 * Zero Hono or React dependencies — consumed directly by CLI scripts, evals, and the HTTP SSE server.
 */
export class AgentRunner {
  private readonly options: AgentRunnerOptions;
  private readonly maxValidationRetries: number;

  constructor(options: AgentRunnerOptions) {
    this.options = options;
    this.maxValidationRetries = options.maxValidationRetries ?? 2;
  }

  /**
   * Starts (or continues) an agent run for a user prompt, yielding `RuntimeEvent`s in real time.
   */
  async *run(userPrompt: string, state?: AgentRunState): AsyncGenerator<RuntimeEvent> {
    const runState = state ?? createInitialRunState(this.options.systemPrompt);
    runState.messages.push({ role: 'user', content: userPrompt });
    yield* this.executeLoop(runState);
  }

  /**
   * Resumes a run paused on `approval_required` (mutating tool HITL or MCP v2 MRTR elicitation).
   */
  async *resumeAfterApproval(
    state: AgentRunState,
    decision: ApprovalDecision,
  ): AsyncGenerator<RuntimeEvent> {
    const pending = state.pendingApproval;
    if (!pending) {
      throw new Error('Cannot resume: run state has no pendingApproval.');
    }
    state.pendingApproval = undefined;

    if (!decision.approved) {
      const reason = decision.reason ?? 'User rejected the tool call.';
      yield {
        type: 'tool_result',
        step: pending.step,
        callId: pending.callId,
        ok: false,
        durationMs: 0,
        output: { rejected: true, reason },
      };
      state.messages.push({
        role: 'tool',
        toolCallId: pending.callId,
        toolName: pending.qualifiedName,
        content: `Tool execution was rejected by the user: ${reason}`,
        isError: true,
      });
    } else {
      const tool = this.options.tools.getTool(pending.qualifiedName);
      if (!tool) {
        yield* this.recordToolError(
          state,
          pending.step,
          pending.callId,
          pending.qualifiedName,
          `Tool "${pending.qualifiedName}" is no longer available.`,
        );
      } else {
        const pausedAgain = yield* this.invokeRegisteredTool(state, tool, {
          step: pending.step,
          callId: pending.callId,
          args: pending.args,
          remainingToolCalls: pending.remainingToolCalls,
          inputResponses: decision.inputResponses,
          requestState: pending.mrtr?.requestState,
        });
        if (pausedAgain) return;
      }
    }

    // Finish any remaining tool calls from the same assistant turn before calling the LLM again
    if (pending.remainingToolCalls.length > 0) {
      const { paused } = yield* this.processToolCalls(
        state,
        pending.step,
        pending.remainingToolCalls,
      );
      if (paused) return;
    }

    yield* this.executeLoop(state);
  }

  private async *executeLoop(state: AgentRunState): AsyncGenerator<RuntimeEvent> {
    const { router, guard, tools, budget, signal } = this.options;
    let consecutiveValidationFailures = 0;

    while (state.step < budget.maxSteps) {
      if (signal?.aborted) {
        yield {
          type: 'run_end',
          reason: 'aborted',
          totalTokens: state.totalTokens,
          externalBytesSent: guard.externalBytesSent,
        };
        return;
      }

      if (this.options.onBeforeStep) {
        const maybeEvent = await this.options.onBeforeStep(state);
        if (maybeEvent) yield maybeEvent;
      }

      state.step += 1;
      const currentStep = state.step;

      // Strip network-tagged tools in zero_leak mode before exposing schemas to the model
      const activeTools = guard.filterByLocality(tools.listTools());

      // Escalate to cloud in hybrid mode if a previous local step failed argument validation
      const task = consecutiveValidationFailures > 0 ? 'escalated' : 'routine';
      const target = router.resolveTarget({
        task,
        localProfile: this.options.localProfile,
        cloudProfile: this.options.cloudProfile,
        localProviderOverride: this.options.localProviderOverride,
      });

      yield {
        type: 'step_start',
        step: currentStep,
        model: target.model,
        route: target.route,
      };

      let turnResult: ModelTurnResult | undefined;
      for await (const chunk of router.streamTurn({
        messages: state.messages,
        tools: activeTools,
        task,
        localProfile: this.options.localProfile,
        cloudProfile: this.options.cloudProfile,
        localProviderOverride: this.options.localProviderOverride,
        signal,
      })) {
        if (chunk.type === 'token') {
          yield { type: 'token_delta', step: currentStep, text: chunk.text };
        } else {
          turnResult = chunk.result;
        }
      }

      if (!turnResult) {
        throw new Error('ModelRouter stream ended without yielding a final turn result.');
      }

      state.totalTokens += turnResult.usage.totalTokens;
      state.totalInputTokens += turnResult.usage.inputTokens;
      state.totalCostUsd += turnResult.estimatedCostUsd;

      state.messages.push({
        role: 'assistant',
        content: turnResult.content,
        toolCalls: turnResult.toolCalls.length > 0 ? turnResult.toolCalls : undefined,
      });

      if (
        state.totalInputTokens > budget.maxInputTokens ||
        state.totalCostUsd > budget.maxCostUsd
      ) {
        yield {
          type: 'run_end',
          reason: 'budget_exceeded',
          totalTokens: state.totalTokens,
          externalBytesSent: guard.externalBytesSent,
        };
        return;
      }

      // No tool calls means the model produced its final answer
      if (turnResult.toolCalls.length === 0) {
        yield {
          type: 'run_end',
          reason: 'completed',
          totalTokens: state.totalTokens,
          externalBytesSent: guard.externalBytesSent,
        };
        return;
      }

      const { paused, hadValidationError } = yield* this.processToolCalls(
        state,
        currentStep,
        turnResult.toolCalls,
      );

      if (paused) {
        return;
      }

      if (hadValidationError) {
        consecutiveValidationFailures += 1;
        if (consecutiveValidationFailures > this.maxValidationRetries) {
          yield {
            type: 'run_end',
            reason: 'max_steps',
            totalTokens: state.totalTokens,
            externalBytesSent: guard.externalBytesSent,
          };
          return;
        }
      } else {
        consecutiveValidationFailures = 0;
      }
    }

    yield {
      type: 'run_end',
      reason: 'max_steps',
      totalTokens: state.totalTokens,
      externalBytesSent: guard.externalBytesSent,
    };
  }

  private async *processToolCalls(
    state: AgentRunState,
    step: number,
    toolCalls: ToolCallMessagePart[],
  ): AsyncGenerator<RuntimeEvent, { paused: boolean; hadValidationError: boolean }> {
    const { guard, tools } = this.options;
    let hadValidationError = false;

    for (let i = 0; i < toolCalls.length; i += 1) {
      const call = toolCalls[i]!;
      const remainingToolCalls = toolCalls.slice(i + 1);
      const tool = tools.getTool(call.name);

      if (!tool) {
        hadValidationError = true;
        yield* this.recordToolError(
          state,
          step,
          call.id,
          call.name,
          `Unknown tool "${call.name}". Choose only from the provided tool list.`,
        );
        continue;
      }

      // Hard transport/runtime locality check before dispatching
      try {
        guard.assertLocalityAllowed(tool.descriptor.qualifiedName, tool.descriptor.locality);
      } catch (err) {
        yield* this.recordToolError(
          state,
          step,
          call.id,
          call.name,
          err instanceof Error ? err.message : String(err),
        );
        continue;
      }

      // 1. Parse JSON arguments
      let parsedArgs: unknown;
      try {
        parsedArgs = call.argumentsJson.trim() ? JSON.parse(call.argumentsJson) : {};
      } catch (err) {
        hadValidationError = true;
        const msg = err instanceof Error ? err.message : String(err);
        yield* this.recordToolError(
          state,
          step,
          call.id,
          call.name,
          `Invalid JSON arguments for "${call.name}": ${msg}. Please return valid JSON matching the schema.`,
        );
        continue;
      }

      // 2. Validate arguments against schema (enables malformed-arg self-correction)
      if (tool.validateArgs) {
        const validation = tool.validateArgs(parsedArgs);
        if (!validation.ok) {
          hadValidationError = true;
          yield* this.recordToolError(
            state,
            step,
            call.id,
            call.name,
            `Argument validation failed for "${call.name}": ${validation.error}. Fix the arguments and retry.`,
          );
          continue;
        }
        parsedArgs = validation.data;
      }

      yield {
        type: 'tool_call',
        step,
        callId: call.id,
        server: tool.descriptor.server,
        name: tool.descriptor.name,
        args: parsedArgs,
      };

      // 3. HITL pause if tool is mutating
      if (tool.descriptor.safety === 'mutating') {
        state.pendingApproval = {
          step,
          callId: call.id,
          server: tool.descriptor.server,
          name: tool.descriptor.name,
          qualifiedName: tool.descriptor.qualifiedName,
          args: parsedArgs,
          remainingToolCalls,
        };
        yield {
          type: 'approval_required',
          step,
          callId: call.id,
          server: tool.descriptor.server,
          name: tool.descriptor.name,
          args: parsedArgs,
        };
        return { paused: true, hadValidationError };
      }

      // 4. Execute read-only tool
      const pausedForMrtr = yield* this.invokeRegisteredTool(state, tool, {
        step,
        callId: call.id,
        args: parsedArgs,
        remainingToolCalls,
      });
      if (pausedForMrtr) {
        return { paused: true, hadValidationError };
      }
    }

    return { paused: false, hadValidationError };
  }

  private async *invokeRegisteredTool(
    state: AgentRunState,
    tool: RegisteredTool,
    params: {
      step: number;
      callId: string;
      args: unknown;
      remainingToolCalls: ToolCallMessagePart[];
      inputResponses?: Record<string, unknown>;
      requestState?: string;
    },
  ): AsyncGenerator<RuntimeEvent, boolean> {
    const startedAt = Date.now();
    let result: ToolExecutionResult;

    try {
      result = await runWithTimeout(
        (signal) =>
          tool.execute(params.args, {
            signal,
            inputResponses: params.inputResponses,
            requestState: params.requestState,
          }),
        this.options.budget.toolTimeoutMs,
        this.options.signal,
      );
    } catch (err) {
      result = {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const durationMs = Date.now() - startedAt;

    if (result.status === 'input_required') {
      state.pendingApproval = {
        step: params.step,
        callId: params.callId,
        server: tool.descriptor.server,
        name: tool.descriptor.name,
        qualifiedName: tool.descriptor.qualifiedName,
        args: params.args,
        remainingToolCalls: params.remainingToolCalls,
        mrtr: result.mrtr,
      };
      yield {
        type: 'approval_required',
        step: params.step,
        callId: params.callId,
        server: tool.descriptor.server,
        name: tool.descriptor.name,
        args: params.args,
        mrtr: result.mrtr,
      };
      return true;
    }

    if (result.status === 'error') {
      yield {
        type: 'tool_result',
        step: params.step,
        callId: params.callId,
        ok: false,
        durationMs,
        output: { error: result.error },
      };
      state.messages.push({
        role: 'tool',
        toolCallId: params.callId,
        toolName: tool.descriptor.qualifiedName,
        content: `Tool error: ${result.error}`,
        isError: true,
      });
      return false;
    }

    let serialized = serializeToolOutput(result.output);
    if (this.options.onAfterToolResult) {
      serialized = await this.options.onAfterToolResult(params.callId, serialized);
    }

    yield {
      type: 'tool_result',
      step: params.step,
      callId: params.callId,
      ok: true,
      durationMs,
      output: result.output,
    };

    state.messages.push({
      role: 'tool',
      toolCallId: params.callId,
      toolName: tool.descriptor.qualifiedName,
      content: serialized,
    });

    return false;
  }

  private async *recordToolError(
    state: AgentRunState,
    step: number,
    callId: string,
    toolName: string,
    message: string,
  ): AsyncGenerator<RuntimeEvent> {
    yield {
      type: 'tool_result',
      step,
      callId,
      ok: false,
      durationMs: 0,
      output: { error: message },
    };
    state.messages.push({
      role: 'tool',
      toolCallId: callId,
      toolName,
      content: message,
      isError: true,
    });
  }
}
