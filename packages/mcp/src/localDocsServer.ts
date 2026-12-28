import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { extractPdfTextFromFile } from './pdfExtractor.js';

export interface LocalDocsServerOptions {
  workspaceDir?: string;
  /** Optional `.agam/tmp` spillover directory allowed for read-only `read_file_chunk` access */
  spilloverDir?: string;
}

const SEARCHABLE_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.json',
  '.csv',
  '.log',
  '.yaml',
  '.yml',
  '.ts',
  '.js',
]);

function canonicalRoot(dir: string): string {
  const abs = resolve(dir);
  if (!existsSync(abs)) {
    mkdirSync(abs, { recursive: true });
  }
  return realpathSync(abs);
}

function isInsideRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

/**
 * Resolves a user/model-supplied relative path strictly inside `rootDir`.
 * Rejects absolute paths, `..` traversal, and symlink escapes.
 */
export function resolveSafeWorkspacePath(
  rootDir: string,
  requestedPath: string,
  options: { allowNonExistent?: boolean } = {},
): string {
  if (!requestedPath || requestedPath.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  if (isAbsolute(requestedPath)) {
    throw new Error(`Absolute paths are not allowed: "${requestedPath}"`);
  }

  const root = canonicalRoot(rootDir);
  const resolved = resolve(root, requestedPath);

  if (!isInsideRoot(root, resolved)) {
    throw new Error(`Path traversal blocked: "${requestedPath}" escapes the workspace root.`);
  }

  if (existsSync(resolved)) {
    const real = realpathSync(resolved);
    if (!isInsideRoot(root, real)) {
      throw new Error(`Symlink escape blocked: "${requestedPath}" points outside workspace root.`);
    }
    return real;
  }

  if (!options.allowNonExistent) {
    throw new Error(`File not found in workspace: "${requestedPath}"`);
  }

  // Walk upward to verify the nearest existing ancestor is still inside root (blocks symlinked parent dirs)
  let ancestor = dirname(resolved);
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (existsSync(ancestor) && !isInsideRoot(root, realpathSync(ancestor))) {
    throw new Error(`Path escapes workspace root via symlinked parent directory.`);
  }

  return resolved;
}

async function walkFiles(
  root: string,
  dir: string,
  extensionFilter?: string,
  out: Array<{ path: string; sizeBytes: number; modifiedAt: string }> = [],
): Promise<Array<{ path: string; sizeBytes: number; modifiedAt: string }>> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(root, full, extensionFilter, out);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (extensionFilter && ext !== extensionFilter) continue;
      const info = await stat(full);
      out.push({
        path: relative(root, full).split(sep).join('/'),
        sizeBytes: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
    }
  }
  return out;
}

function jsonTextResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorTextResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

/**
 * Creates Agam's built-in stateless Local Document MCP v2 server (`local_only`).
 *
 * Exposes 4 read-only document inspection tools and 1 mutating summary writer
 * (which triggers HITL approval in Agam's AgentRunner).
 */
export function createLocalDocsServer(options: LocalDocsServerOptions = {}): McpServer {
  const workspaceDir = options.workspaceDir ?? process.env.AGAM_WORKSPACE_DIR ?? './workspace';
  const spilloverDir = options.spilloverDir ?? process.env.AGAM_SPILLOVER_DIR ?? '.agam/tmp';

  const server = new McpServer(
    { name: 'agam-local-docs', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  // 1. list_workspace_files (read_only)
  server.registerTool(
    'list_workspace_files',
    {
      description: 'List local documents inside the Agam workspace directory.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: z.object({
        subdir: z
          .string()
          .optional()
          .describe('Optional relative subdirectory inside the workspace (defaults to workspace root)'),
        extension: z
          .string()
          .optional()
          .describe('Optional file extension filter such as ".pdf" or ".md"'),
      }),
    },
    async ({ subdir, extension }) => {
      try {
        const root = canonicalRoot(workspaceDir);
        const startDir = subdir
          ? resolveSafeWorkspacePath(root, subdir, { allowNonExistent: true })
          : root;
        if (!existsSync(startDir)) {
          return jsonTextResult({ count: 0, files: [] });
        }
        const normalizedExt = extension
          ? (extension.startsWith('.') ? extension : `.${extension}`).toLowerCase()
          : undefined;

        const files = await walkFiles(root, startDir, normalizedExt);
        files.sort((a, b) => a.path.localeCompare(b.path));
        return jsonTextResult({ count: files.length, files });
      } catch (err) {
        return errorTextResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 2. extract_pdf_text (read_only)
  server.registerTool(
    'extract_pdf_text',
    {
      description: 'Extract plain text from a local PDF file in the workspace (offline).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: z.object({
        path: z.string().min(1).describe('Relative path to the PDF file inside the workspace'),
        startPage: z.int().positive().optional().describe('Optional 1-based first page to extract'),
        endPage: z.int().positive().optional().describe('Optional 1-based last page to extract'),
      }),
    },
    async ({ path: relPath, startPage, endPage }) => {
      try {
        if (extname(relPath).toLowerCase() !== '.pdf') {
          return errorTextResult(`Expected a .pdf file, got "${relPath}".`);
        }
        const safePath = resolveSafeWorkspacePath(workspaceDir, relPath);
        const extracted = await extractPdfTextFromFile(safePath, { startPage, endPage });
        return jsonTextResult({
          path: relPath,
          totalPages: extracted.totalPages,
          startPage: extracted.startPage,
          endPage: extracted.endPage,
          text: extracted.text,
        });
      } catch (err) {
        return errorTextResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 3. read_file_chunk (read_only)
  server.registerTool(
    'read_file_chunk',
    {
      description:
        'Read a bounded range of lines from a local text/Markdown file in the workspace (or an Agam spillover log).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: z.object({
        path: z.string().min(1).describe('Relative file path inside workspace (or ".agam/tmp/<file>.log")'),
        startLine: z.int().positive().default(1).describe('1-based starting line number'),
        maxLines: z.int().positive().max(500).default(200).describe('Maximum lines to return (up to 500)'),
      }),
    },
    async ({ path: relPath, startLine, maxLines }) => {
      try {
        let safePath: string;
        if (relPath.startsWith('.agam/tmp/')) {
          const spilloverRel = relPath.slice('.agam/tmp/'.length);
          safePath = resolveSafeWorkspacePath(spilloverDir, spilloverRel);
        } else {
          safePath = resolveSafeWorkspacePath(workspaceDir, relPath);
        }

        const content = await readFile(safePath, 'utf-8');
        const allLines = content.split(/\r?\n/);
        const startIdx = Math.min(startLine - 1, allLines.length);
        const endIdx = Math.min(startIdx + maxLines, allLines.length);
        const slice = allLines.slice(startIdx, endIdx);

        return jsonTextResult({
          path: relPath,
          startLine: startIdx + 1,
          endLine: endIdx,
          totalLines: allLines.length,
          hasMore: endIdx < allLines.length,
          content: slice.join('\n'),
        });
      } catch (err) {
        return errorTextResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 4. search_local_docs (read_only)
  server.registerTool(
    'search_local_docs',
    {
      description: 'Search local text and Markdown documents in the workspace for a keyword or phrase.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: z.object({
        query: z.string().min(1).describe('Case-insensitive keyword or phrase to search for'),
        subdir: z
          .string()
          .optional()
          .describe('Optional relative subdirectory inside the workspace to restrict search'),
        maxMatches: z.int().positive().max(100).default(30).describe('Maximum matching lines to return'),
      }),
    },
    async ({ query, subdir, maxMatches }) => {
      try {
        const root = canonicalRoot(workspaceDir);
        const startDir = subdir
          ? resolveSafeWorkspacePath(root, subdir, { allowNonExistent: true })
          : root;
        if (!existsSync(startDir)) {
          return jsonTextResult({ query, matchCount: 0, matches: [] });
        }
        const files = await walkFiles(root, startDir);
        const needle = query.toLowerCase();
        const matches: Array<{ path: string; line: number; snippet: string }> = [];

        for (const file of files) {
          if (matches.length >= maxMatches) break;
          if (!SEARCHABLE_EXTENSIONS.has(extname(file.path).toLowerCase())) continue;

          const safePath = resolveSafeWorkspacePath(root, file.path);
          const content = await readFile(safePath, 'utf-8');
          const lines = content.split(/\r?\n/);

          for (let i = 0; i < lines.length; i += 1) {
            const lineText = lines[i]!;
            if (lineText.toLowerCase().includes(needle)) {
              matches.push({
                path: file.path,
                line: i + 1,
                snippet: lineText.trim().slice(0, 240),
              });
              if (matches.length >= maxMatches) break;
            }
          }
        }

        return jsonTextResult({ query, matchCount: matches.length, matches });
      } catch (err) {
        return errorTextResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // 5. write_markdown_summary (mutating — triggers HITL approval in AgentRunner)
  server.registerTool(
    'write_markdown_summary',
    {
      description:
        'Write a Markdown summary file inside the workspace directory. Requires user approval before execution.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      inputSchema: z.object({
        path: z.string().min(1).describe('Relative ".md" output path inside the workspace'),
        content: z.string().min(1).describe('Markdown content to write'),
        overwrite: z
          .boolean()
          .default(false)
          .describe('Whether to overwrite an existing file at that path'),
      }),
    },
    async ({ path: relPath, content, overwrite }) => {
      try {
        if (extname(relPath).toLowerCase() !== '.md') {
          return errorTextResult(`write_markdown_summary only writes .md files, got "${relPath}".`);
        }

        const safePath = resolveSafeWorkspacePath(workspaceDir, relPath, {
          allowNonExistent: true,
        });

        if (!overwrite && existsSync(safePath)) {
          return errorTextResult(
            `File "${relPath}" already exists. Pass overwrite: true to replace it.`,
          );
        }

        await mkdir(dirname(safePath), { recursive: true });
        await writeFile(safePath, content, 'utf-8');

        return jsonTextResult({
          path: relPath,
          bytesWritten: Buffer.byteLength(content, 'utf-8'),
        });
      } catch (err) {
        return errorTextResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  return server;
}

const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  serveStdio(() => createLocalDocsServer());
}
