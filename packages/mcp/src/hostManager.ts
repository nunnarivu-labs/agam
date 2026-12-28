import {
  Client,
  isInputRequiredResult,
  specTypeSchemas,
  StreamableHTTPClientTransport,
  withInputRequired,
  type CallToolResult,
  type FetchLike,
  type Tool as McpTool,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type {
  McpConfig,
  McpServerConfig,
  McpServerRuntimeStatus,
  PrivacyMode,
  RegisteredTool,
  ToolDescriptor,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolExecutor,
  ToolSafety,
} from '@agam/shared';

interface ConnectedServer {
  config: McpServerConfig;
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  toolNames: string[];
}

export interface McpHostManagerOptions {
  /** Optional custom fetch (e.g. LocalGuard.guardedFetch) for Streamable HTTP servers */
  fetch?: FetchLike;
  /** Working directory fallback for stdio servers without an explicit `cwd` */
  defaultCwd?: string;
  /** Extra environment variables passed to spawned stdio servers */
  defaultEnv?: Record<string, string>;
}

/**
 * Recursively sorts object keys so serialized JSON Schemas remain byte-for-byte stable
 * across runs, maximizing LLM KV prefix-cache hits.
 */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Safe-by-default tool safety resolution:
 * 1. Explicit `toolSafetyOverrides` in mcp.config.json wins.
 * 2. MCP tool annotation `readOnlyHint === true` marks as `read_only`.
 * 3. Everything else defaults to `mutating` (enforcing HITL approval).
 */
export function resolveToolSafety(tool: McpTool, serverConfig: McpServerConfig): ToolSafety {
  const override = serverConfig.toolSafetyOverrides?.[tool.name];
  if (override) return override;
  if (tool.annotations?.readOnlyHint === true) return 'read_only';
  return 'mutating';
}

function extractToolOutput(result: CallToolResult): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const textBlocks = (result.content ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text);

  if (textBlocks.length === 1) {
    const raw = textBlocks[0]!;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (textBlocks.length > 1) {
    return textBlocks.join('\n');
  }
  return result.content ?? null;
}

function extractErrorText(result: CallToolResult): string {
  const text = (result.content ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
  return text || 'MCP tool returned an error.';
}

/**
 * Multi-transport MCP TypeScript SDK v2 Host Manager.
 *
 * Connects to `stdio` and `Streamable HTTP` MCP servers, discovers and sorts tools
 * deterministically for KV cache stability, tags safety/locality, handles MCP v2
 * Multi Round-Trip Requests (`InputRequiredResult`), and tears down child processes cleanly.
 */
export class McpHostManager implements ToolExecutor {
  private readonly options: McpHostManagerOptions;
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly connected = new Map<string, ConnectedServer>();
  private readonly errors = new Map<string, string>();
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(options: McpHostManagerOptions = {}) {
    this.options = options;
  }

  /**
   * Connects to all enabled servers in `mcpConfig`.
   * Individual server failures are recorded in `getStatuses()` instead of crashing startup.
   */
  async connectAll(mcpConfig: McpConfig): Promise<void> {
    for (const serverConfig of mcpConfig.servers) {
      this.configs.set(serverConfig.id, serverConfig);
      if (!serverConfig.enabled) continue;
      try {
        await this.connectServer(serverConfig);
      } catch (err) {
        this.errors.set(
          serverConfig.id,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  async connectServer(serverConfig: McpServerConfig): Promise<void> {
    this.configs.set(serverConfig.id, serverConfig);
    this.errors.delete(serverConfig.id);

    // Close any prior connection for the same server ID
    await this.disconnectServer(serverConfig.id);

    const client = new Client(
      { name: 'agam-mcp-host', version: '0.1.0' },
      {
        versionNegotiation: { mode: 'auto' },
        capabilities: {
          elicitation: { form: {} },
        },
        inputRequired: { autoFulfill: false },
      },
    );

    const transport =
      serverConfig.transport === 'stdio'
        ? new StdioClientTransport({
            command: serverConfig.command,
            args: serverConfig.args,
            cwd: serverConfig.cwd ?? this.options.defaultCwd,
            env: {
              ...process.env,
              ...this.options.defaultEnv,
              ...serverConfig.env,
            } as Record<string, string>,
            stderr: 'pipe',
          })
        : new StreamableHTTPClientTransport(new URL(serverConfig.url), {
            fetch: this.options.fetch,
            requestInit: serverConfig.headers
              ? { headers: serverConfig.headers }
              : undefined,
          });

    try {
      await client.connect(transport);
      const { tools: discovered } = await client.listTools();

      const sortedDiscovered = [...discovered].sort((a, b) => a.name.localeCompare(b.name));
      const toolNames: string[] = [];

      for (const mcpTool of sortedDiscovered) {
        const qualifiedName = `${serverConfig.id}__${mcpTool.name}`;
        const descriptor: ToolDescriptor = {
          qualifiedName,
          server: serverConfig.id,
          name: mcpTool.name,
          description: mcpTool.description ?? '',
          inputSchema: canonicalizeJson(mcpTool.inputSchema ?? { type: 'object' }) as Record<
            string,
            unknown
          >,
          safety: resolveToolSafety(mcpTool, serverConfig),
          locality: serverConfig.locality,
        };

        const registered: RegisteredTool = {
          descriptor,
          execute: (args, ctx) => this.callMcpTool(client, mcpTool.name, args, ctx),
        };

        this.tools.set(qualifiedName, registered);
        toolNames.push(qualifiedName);
      }

      this.connected.set(serverConfig.id, {
        config: serverConfig,
        client,
        transport,
        toolNames,
      });
    } catch (err) {
      await transport.close().catch(() => {});
      throw err;
    }
  }

  private async callMcpTool(
    client: Client,
    toolName: string,
    args: unknown,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const params: Record<string, unknown> = {
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {},
    };
    if (ctx.inputResponses !== undefined) {
      params.inputResponses = ctx.inputResponses;
    }
    if (ctx.requestState !== undefined) {
      params.requestState = ctx.requestState;
    }

    const result = await client.request(
      {
        method: 'tools/call',
        params,
      } as Parameters<Client['request']>[0],
      withInputRequired(specTypeSchemas.CallToolResult),
      {
        signal: ctx.signal as AbortSignal | undefined,
        allowInputRequired: true,
      },
    );

    if (isInputRequiredResult(result)) {
      return {
        status: 'input_required',
        mrtr: {
          inputRequests: result.inputRequests as Record<string, unknown>,
          requestState: result.requestState,
        },
      };
    }

    if (result.isError) {
      return {
        status: 'error',
        error: extractErrorText(result),
      };
    }

    return {
      status: 'ok',
      output: extractToolOutput(result),
    };
  }

  listTools(): ToolDescriptor[] {
    return [...this.tools.values()]
      .map((t) => t.descriptor)
      .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
  }

  getTool(qualifiedName: string): RegisteredTool | undefined {
    return this.tools.get(qualifiedName);
  }

  getStatuses(privacyMode: PrivacyMode = 'local'): McpServerRuntimeStatus[] {
    const statuses: McpServerRuntimeStatus[] = [];
    for (const [id, cfg] of this.configs.entries()) {
      const conn = this.connected.get(id);
      const blockedByLocalMode = privacyMode === 'local' && cfg.locality !== 'local_only';
      statuses.push({
        id,
        description: cfg.description,
        transport: cfg.transport,
        locality: cfg.locality,
        connected: Boolean(conn),
        blockedByLocalMode,
        toolCount: conn?.toolNames.length ?? 0,
        error: this.errors.get(id),
      });
    }
    return statuses.sort((a, b) => a.id.localeCompare(b.id));
  }

  async disconnectServer(serverId: string): Promise<void> {
    const existing = this.connected.get(serverId);
    if (!existing) return;
    this.connected.delete(serverId);
    for (const name of existing.toolNames) {
      this.tools.delete(name);
    }
    await existing.transport.close().catch(() => {});
  }

  async close(): Promise<void> {
    const ids = [...this.connected.keys()];
    await Promise.all(ids.map((id) => this.disconnectServer(id)));
  }
}
