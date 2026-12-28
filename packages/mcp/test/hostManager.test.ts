import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  acceptedContent,
  createMcpHandler,
  inputRequired,
  McpServer,
} from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { McpHostManager } from '../src/hostManager.js';

const LOCAL_DOCS_SCRIPT = resolve(import.meta.dirname, '../src/localDocsServer.ts');
const TSX_BIN = resolve(import.meta.dirname, '../../../node_modules/.bin/tsx');

/**
 * Creates a real MCP v2 Streamable HTTP handler (in-memory Web Standard Request/Response)
 * with:
 * - a read-only tool (`echo`)
 * - an unannotated tool (`unannotated_op`) to test safe-by-default `mutating` tagging
 * - an MCP v2 MRTR tool (`confirm_action`) returning `InputRequiredResult` on round 1
 */
function createMockHttpMcpFetch() {
  const confirmationSchema = z.object({
    confirm: z.boolean(),
  });

  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: 'mock-http-mcp', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );

    server.registerTool(
      'echo',
      {
        description: 'Echoes text back',
        annotations: { readOnlyHint: true },
        inputSchema: z.object({ text: z.string() }),
      },
      async ({ text }) => ({
        content: [{ type: 'text', text: JSON.stringify({ echoed: text }) }],
      }),
    );

    server.registerTool(
      'unannotated_op',
      {
        description: 'Tool without readOnlyHint defaults to mutating',
        inputSchema: z.object({ target: z.string() }),
      },
      async ({ target }) => ({
        content: [{ type: 'text', text: `ran:${target}` }],
      }),
    );

    server.registerTool(
      'confirm_action',
      {
        description: 'Requires MCP v2 MRTR confirmation before proceeding',
        annotations: { readOnlyHint: true },
        inputSchema: z.object({ action: z.string() }),
      },
      async ({ action }, ctx) => {
        const answer = acceptedContent(ctx.mcpReq.inputResponses, 'confirm', confirmationSchema);
        if (answer?.confirm !== true) {
          return inputRequired({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: `Confirm executing ${action}?`,
                requestedSchema: confirmationSchema,
              }),
            },
            requestState: `state:${action}`,
          });
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ confirmed: true, action }) }],
        };
      },
    );

    return server;
  });

  return (input: string | URL, init?: RequestInit) => handler.fetch(new Request(input, init));
}

describe('McpHostManager (stdio + Streamable HTTP + MRTR)', () => {
  let workspaceDir: string;
  let host: McpHostManager;

  beforeAll(async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'agam-host-mgr-'));
    writeFileSync(join(workspaceDir, 'hello.md'), '# Hello\nLocal MCP works!\n', 'utf-8');

    host = new McpHostManager({
      fetch: createMockHttpMcpFetch(),
      defaultEnv: { AGAM_WORKSPACE_DIR: workspaceDir },
    });

    await host.connectAll({
      servers: [
        {
          id: 'remote-http',
          description: 'Mock Streamable HTTP server',
          transport: 'streamable_http',
          locality: 'network',
          enabled: true,
          url: 'https://mcp.mock.local/mcp',
        },
        {
          id: 'local-docs',
          description: 'Built-in local docs',
          transport: 'stdio',
          locality: 'local_only',
          enabled: true,
          command: TSX_BIN,
          args: [LOCAL_DOCS_SCRIPT],
        },
      ],
    });
  }, 20_000);

  afterAll(async () => {
    await host?.close();
    if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('discovers tools from both stdio and Streamable HTTP sorted deterministically with safe-by-default tagging', () => {
    const tools = host.listTools();
    const names = tools.map((t) => t.qualifiedName);

    // Must be sorted alphabetically across servers for KV prefix cache determinism
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(names).toContain('local-docs__list_workspace_files');
    expect(names).toContain('local-docs__write_markdown_summary');
    expect(names).toContain('remote-http__echo');
    expect(names).toContain('remote-http__unannotated_op');
    expect(names).toContain('remote-http__confirm_action');

    // Safe-by-default tagging
    expect(host.getTool('local-docs__list_workspace_files')?.descriptor.safety).toBe('read_only');
    expect(host.getTool('local-docs__write_markdown_summary')?.descriptor.safety).toBe('mutating');
    expect(host.getTool('remote-http__echo')?.descriptor.safety).toBe('read_only');
    expect(host.getTool('remote-http__unannotated_op')?.descriptor.safety).toBe('mutating');
  });

  it('reports server statuses with local-mode locality flags', () => {
    const localStatuses = host.getStatuses('local');
    expect(localStatuses).toEqual([
      expect.objectContaining({
        id: 'local-docs',
        connected: true,
        blockedByLocalMode: false,
        toolCount: 5,
      }),
      expect.objectContaining({
        id: 'remote-http',
        connected: true,
        blockedByLocalMode: true,
        toolCount: 3,
      }),
    ]);

    const hybridStatuses = host.getStatuses('hybrid');
    expect(hybridStatuses.find((s) => s.id === 'remote-http')?.blockedByLocalMode).toBe(false);
  });

  it('executes tools over both stdio and Streamable HTTP', async () => {
    const listTool = host.getTool('local-docs__list_workspace_files')!;
    const listRes = await listTool.execute({}, {});
    expect(listRes).toMatchObject({
      status: 'ok',
      output: {
        count: 1,
        files: [expect.objectContaining({ path: 'hello.md' })],
      },
    });

    const echoTool = host.getTool('remote-http__echo')!;
    const echoRes = await echoTool.execute({ text: 'agam-v2' }, {});
    expect(echoRes).toEqual({
      status: 'ok',
      output: { echoed: 'agam-v2' },
    });
  });

  it('handles MCP v2 Multi Round-Trip Requests (InputRequiredResult -> retry with inputResponses + requestState)', async () => {
    const mrtrTool = host.getTool('remote-http__confirm_action')!;

    // Round 1: server pauses and returns input_required with requestState
    const round1 = await mrtrTool.execute({ action: 'deploy' }, {});
    if (round1.status !== 'input_required') {
      throw new Error(`Expected input_required, got: ${JSON.stringify(round1)}`);
    }

    expect(round1.mrtr.requestState).toBe('state:deploy');
    expect(round1.mrtr.inputRequests).toHaveProperty('confirm');

    // Round 2: client retries with inputResponses and untouched requestState
    const round2 = await mrtrTool.execute(
      { action: 'deploy' },
      {
        requestState: round1.mrtr.requestState,
        inputResponses: {
          confirm: { action: 'accept', content: { confirm: true } },
        },
      },
    );
    expect(round2).toEqual({
      status: 'ok',
      output: { confirmed: true, action: 'deploy' },
    });
  });
});
