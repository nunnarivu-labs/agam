import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SERVER_SCRIPT = resolve(import.meta.dirname, '../src/localDocsServer.ts');
const TSX_BIN = resolve(import.meta.dirname, '../../../node_modules/.bin/tsx');

/**
 * Generates a minimal valid single-page PDF 1.4 document containing plain ASCII text.
 */
function buildMinimalPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 14 Tf 50 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += obj;
  }

  const xrefStart = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

function parseJsonToolText(result: { content?: unknown }): unknown {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  const firstText = content?.find((c) => c.type === 'text')?.text ?? '';
  return JSON.parse(firstText);
}

describe('localDocsServer (MCP v2 stdio)', () => {
  let workspaceDir: string;
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'agam-local-docs-'));
    mkdirSync(join(workspaceDir, 'notes'), { recursive: true });
    writeFileSync(
      join(workspaceDir, 'notes', 'q4-review.md'),
      '# Q4 Private Review\nLine 2: Revenue grew 18%.\nLine 3: Keep this document strictly local.\n',
      'utf-8',
    );
    writeFileSync(
      join(workspaceDir, 'report.pdf'),
      buildMinimalPdf('Agam Zero-Leak Private Report 2026'),
    );

    client = new Client({ name: 'agam-test-client', version: '0.1.0' });
    transport = new StdioClientTransport({
      command: TSX_BIN,
      args: [SERVER_SCRIPT],
      env: {
        ...process.env,
        AGAM_WORKSPACE_DIR: workspaceDir,
      } as Record<string, string>,
    });

    await client.connect(transport);
  }, 15_000);

  afterAll(async () => {
    await transport?.close();
    if (workspaceDir) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('lists all 5 local document tools with readOnlyHint annotations', async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect([...byName.keys()].sort()).toEqual([
      'extract_pdf_text',
      'list_workspace_files',
      'read_file_chunk',
      'search_local_docs',
      'write_markdown_summary',
    ]);
    expect(byName.get('list_workspace_files')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('extract_pdf_text')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('write_markdown_summary')?.annotations?.readOnlyHint).toBe(false);
  });

  it('lists workspace files and supports extension filtering', async () => {
    const allRes = await client.callTool({ name: 'list_workspace_files', arguments: {} });
    const allData = parseJsonToolText(allRes) as { count: number; files: Array<{ path: string }> };
    expect(allData.count).toBe(2);
    expect(allData.files.map((f) => f.path)).toEqual(['notes/q4-review.md', 'report.pdf']);

    const pdfOnly = await client.callTool({
      name: 'list_workspace_files',
      arguments: { extension: 'pdf' },
    });
    const pdfData = parseJsonToolText(pdfOnly) as { files: Array<{ path: string }> };
    expect(pdfData.files.map((f) => f.path)).toEqual(['report.pdf']);
  });

  it('extracts text offline from a local PDF file', async () => {
    const res = await client.callTool({
      name: 'extract_pdf_text',
      arguments: { path: 'report.pdf' },
    });
    expect(res.isError).not.toBe(true);
    const data = parseJsonToolText(res) as { totalPages: number; text: string };
    expect(data.totalPages).toBe(1);
    expect(data.text).toContain('Agam Zero-Leak Private Report 2026');
  });

  it('reads bounded line chunks and searches across workspace documents', async () => {
    const chunkRes = await client.callTool({
      name: 'read_file_chunk',
      arguments: { path: 'notes/q4-review.md', startLine: 2, maxLines: 1 },
    });
    const chunk = parseJsonToolText(chunkRes) as {
      startLine: number;
      endLine: number;
      hasMore: boolean;
      content: string;
    };
    expect(chunk.startLine).toBe(2);
    expect(chunk.endLine).toBe(2);
    expect(chunk.hasMore).toBe(true);
    expect(chunk.content).toBe('Line 2: Revenue grew 18%.');

    const searchRes = await client.callTool({
      name: 'search_local_docs',
      arguments: { query: 'strictly local' },
    });
    const search = parseJsonToolText(searchRes) as {
      matchCount: number;
      matches: Array<{ path: string; line: number; snippet: string }>;
    };
    expect(search.matchCount).toBe(1);
    expect(search.matches[0]).toMatchObject({
      path: 'notes/q4-review.md',
      line: 3,
    });
  });

  it('writes markdown summaries safely and blocks path traversal attacks', async () => {
    const writeRes = await client.callTool({
      name: 'write_markdown_summary',
      arguments: {
        path: 'summaries/q4.md',
        content: '# Summary\nRevenue grew 18%.\n',
      },
    });
    expect(writeRes.isError).not.toBe(true);
    expect(readFileSync(join(workspaceDir, 'summaries', 'q4.md'), 'utf-8')).toContain('18%');

    // Refuses overwrite by default
    const duplicateRes = await client.callTool({
      name: 'write_markdown_summary',
      arguments: {
        path: 'summaries/q4.md',
        content: '# Overwrite attempt',
      },
    });
    expect(duplicateRes.isError).toBe(true);

    // Blocks ../ path traversal on both read and write
    const readEscape = await client.callTool({
      name: 'read_file_chunk',
      arguments: { path: '../../package.json' },
    });
    expect(readEscape.isError).toBe(true);

    const writeEscape = await client.callTool({
      name: 'write_markdown_summary',
      arguments: { path: '../escape.md', content: '# Nope' },
    });
    expect(writeEscape.isError).toBe(true);
  });
});
