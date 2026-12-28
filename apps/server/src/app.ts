import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { McpHostManager } from '@agam/mcp';
import {
  AgentRunner,
  ContextManager,
  createInitialRunState,
  InMemoryToolRegistry,
  LocalGuard,
  LocalModeViolationError,
  ModelRouter,
  type AgentRunState,
  type ToolExecutor,
} from '@agam/runtime';
import {
  AgamConfigSchema,
  ApproveToolRequestSchema,
  CreateSessionRequestSchema,
  McpConfigSchema,
  PrivacyModeSchema,
  StartRunRequestSchema,
  type AgamConfig,
  type McpConfig,
  type PrivacyMode,
  type RuntimeEvent,
} from '@agam/shared';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { AgamDb } from './db.js';

export interface CreateAppOptions {
  config?: AgamConfig;
  tools?: ToolExecutor;
  mcpHost?: McpHostManager;
  db?: AgamDb;
  dbPath?: string;
  workspaceDir?: string;
  spilloverDir?: string;
  baseFetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  staticWebDir?: string;
}

const ALLOWED_UPLOAD_EXTENSIONS = new Set(['.pdf', '.md', '.txt', '.json', '.csv']);
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

export function findRepoRoot(): string {
  const candidates = [process.cwd(), resolve(import.meta.dirname, '../../..')];
  return candidates.find((dir) => existsSync(resolve(dir, 'agam.config.json'))) ?? process.cwd();
}

export function loadDefaultConfig(): AgamConfig {
  const configPath = resolve(findRepoRoot(), 'agam.config.json');
  if (!existsSync(configPath)) {
    throw new Error('Could not locate agam.config.json in workspace root.');
  }
  return AgamConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf-8')));
}

export function loadDefaultMcpConfig(): McpConfig {
  const configPath = resolve(findRepoRoot(), 'mcp.config.json');
  if (!existsSync(configPath)) {
    return { servers: [] };
  }
  return McpConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf-8')));
}

function createDefaultDemoTools(): ToolExecutor {
  return new InMemoryToolRegistry().register({
    descriptor: {
      qualifiedName: 'system__get_local_time',
      server: 'system',
      name: 'get_local_time',
      description: 'Returns the current local date and time on the user machine',
      inputSchema: { type: 'object', properties: {} },
      safety: 'read_only',
      locality: 'local_only',
    },
    execute: async () => ({
      status: 'ok',
      output: { iso: new Date().toISOString(), local: new Date().toLocaleString() },
    }),
  });
}

function deriveSessionTitle(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, ' ').trim();
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}…` : cleaned || 'Untitled Session';
}

function sanitizeSessionSegment(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function scopeToolsToSession(baseTools: ToolExecutor, sessionId: string): ToolExecutor {
  const prefix = `${sanitizeSessionSegment(sessionId)}/`;
  const sessionFolder = sanitizeSessionSegment(sessionId);

  const scopePathArg = (rawPath: unknown): unknown => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return rawPath;
    if (rawPath.startsWith('.agam/tmp/') || rawPath.startsWith(prefix)) return rawPath;
    if (rawPath.includes('..') || rawPath.startsWith('/')) return rawPath;
    return `${prefix}${rawPath.replace(/^\.\//, '')}`;
  };

  const scopeSubdirArg = (rawSubdir: unknown): string => {
    if (typeof rawSubdir !== 'string' || !rawSubdir.trim() || rawSubdir === '.') {
      return sessionFolder;
    }
    if (rawSubdir === sessionFolder || rawSubdir.startsWith(prefix)) return rawSubdir;
    if (rawSubdir.includes('..') || rawSubdir.startsWith('/')) return rawSubdir;
    return `${prefix}${rawSubdir.replace(/^\.\//, '')}`;
  };

  return {
    listTools: () => baseTools.listTools(),
    getTool: (qualifiedName: string) => {
      const tool = baseTools.getTool(qualifiedName);
      if (!tool || tool.descriptor.server !== 'local-docs') return tool;

      return {
        ...tool,
        execute: async (rawArgs, ctx) => {
          const args =
            rawArgs && typeof rawArgs === 'object'
              ? { ...(rawArgs as Record<string, unknown>) }
              : {};

          if (tool.descriptor.name === 'list_workspace_files' || tool.descriptor.name === 'search_local_docs') {
            args.subdir = scopeSubdirArg(args.subdir);
          } else if ('path' in args) {
            args.path = scopePathArg(args.path);
          }

          return tool.execute(args, ctx);
        },
      };
    },
  };
}

export function createApp(options: CreateAppOptions = {}) {
  const repoRoot = findRepoRoot();
  const config = options.config ?? loadDefaultConfig();
  const env = options.env ?? process.env;
  const tools = options.tools ?? options.mcpHost ?? createDefaultDemoTools();
  const workspaceDir = resolve(options.workspaceDir ?? resolve(repoRoot, config.workspaceDir));
  const spilloverDir = resolve(options.spilloverDir ?? resolve(repoRoot, '.agam/tmp'));
  const db =
    options.db ??
    new AgamDb(options.dbPath ?? resolve(repoRoot, '.agam/agam.sqlite'));

  mkdirSync(workspaceDir, { recursive: true });

  const app = new Hono();

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/mcp/servers', (c) => {
    const rawMode = c.req.query('privacyMode');
    const parsedMode = PrivacyModeSchema.safeParse(rawMode);
    const mode: PrivacyMode = parsedMode.success ? parsedMode.data : config.defaultPrivacyMode;
    return c.json({
      servers: options.mcpHost ? options.mcpHost.getStatuses(mode) : [],
    });
  });

  /**
   * Returns public model profile metadata for the Web UI — never exposes raw API keys.
   */
  app.get('/api/config', (c) => {
    const localProfiles = Object.fromEntries(
      Object.entries(config.localProfiles).map(([id, p]) => [
        id,
        {
          id,
          label: p.label ?? id,
          preset: p.preset,
          baseUrl: p.baseUrl,
          apiMode: p.apiMode,
          model: p.model,
        },
      ]),
    );

    const cloudProfiles = Object.fromEntries(
      Object.entries(config.cloudProfiles).map(([id, p]) => [
        id,
        {
          id,
          label: p.label ?? id,
          enabled: p.enabled,
          provider: p.provider,
          baseUrl: p.baseUrl,
          model: p.model,
          apiKeyEnvVar: p.apiKeyEnvVar,
          hasApiKey: Boolean(env[p.apiKeyEnvVar]),
        },
      ]),
    );

    return c.json({
      defaultPrivacyMode: config.defaultPrivacyMode,
      defaultLocalProfile: config.defaultLocalProfile,
      defaultCloudProfile: config.defaultCloudProfile,
      localProfiles,
      cloudProfiles,
      defaultBudget: config.defaultBudget,
    });
  });

  /**
   * Queries a local OpenAI-compatible server's `/models` endpoint (LM Studio / Ollama)
   * strictly through LocalGuard so discovery never leaves loopback.
   */
  app.get('/api/models/local', async (c) => {
    const profileId = c.req.query('profile') || config.defaultLocalProfile;
    const customBaseUrl = c.req.query('baseUrl')?.trim();
    const profile = config.localProfiles[profileId];

    const rawBaseUrl = customBaseUrl || profile?.baseUrl;
    if (!rawBaseUrl) {
      return c.json({ error: `Unknown local profile "${profileId}".` }, 400);
    }

    const baseUrl = rawBaseUrl.replace(/\/+$/, '');
    const modelsUrl = `${baseUrl}/models`;
    const localGuard = new LocalGuard('local', options.baseFetch);

    try {
      const res = await localGuard.guardedFetch(modelsUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(4000),
      });

      if (!res.ok) {
        return c.json({
          baseUrl,
          models: [],
          error: `Server responded with ${res.status} ${res.statusText}`,
        });
      }

      const payload = (await res.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string; model?: string }>;
      };

      const ids = new Set<string>();
      for (const item of payload.data ?? []) {
        if (typeof item.id === 'string' && item.id.trim()) ids.add(item.id.trim());
      }
      for (const item of payload.models ?? []) {
        const name = item.name ?? item.model;
        if (typeof name === 'string' && name.trim()) ids.add(name.trim());
      }

      return c.json({
        baseUrl,
        models: [...ids].sort((a, b) => a.localeCompare(b)),
      });
    } catch (err) {
      if (err instanceof LocalModeViolationError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json({
        baseUrl,
        models: [],
        error: err instanceof Error ? err.message : 'Failed to reach local model server',
      });
    }
  });

  // --- Sessions & Replay ---

  app.get('/api/sessions', (c) => {
    return c.json({ sessions: db.listSessions() });
  });

  app.post('/api/sessions', async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = CreateSessionRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'Invalid session request', details: parsed.error.issues }, 400);
    }

    const id = randomUUID();
    const record = db.upsertSession({
      id,
      title: parsed.data.title ?? 'New Session',
      privacyMode: parsed.data.privacyMode,
      state: createInitialRunState(),
      externalBytesSent: 0,
    });
    return c.json({
      session: {
        id: record.id,
        title: record.title,
        privacyMode: record.privacyMode,
        externalBytesSent: record.externalBytesSent,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
    }, 201);
  });

  app.get('/api/sessions/:id/traces', (c) => {
    const id = c.req.param('id');
    const session = db.getSession(id);
    if (!session) {
      return c.json({ error: `Session "${id}" not found.` }, 404);
    }

    const events = db.listSessionEvents(id);
    const pendingRun = db.getLatestPendingRunForSession(id);
    const messages = session.state.messages
      .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content.trim().length > 0))
      .map((m, idx) => ({
        id: `${id}_msg_${idx}`,
        role: m.role as 'user' | 'assistant',
        content: m.content,
      }));

    return c.json({
      session: {
        id: session.id,
        title: session.title,
        privacyMode: session.privacyMode,
        externalBytesSent: session.externalBytesSent,
        totalTokens: session.state.totalTokens,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      },
      messages,
      events,
      pendingRun: pendingRun?.pendingApproval
        ? {
            runId: pendingRun.id,
            approval: pendingRun.pendingApproval,
          }
        : null,
    });
  });

  app.delete('/api/sessions/:id', (c) => {
    const id = c.req.param('id');
    db.deleteSession(id);
    const sessionDir = resolve(workspaceDir, sanitizeSessionSegment(id));
    if (existsSync(sessionDir)) {
      rmSync(sessionDir, { recursive: true, force: true });
    }
    return c.json({ ok: true });
  });

  // --- Per-Session Local Workspace Files ---

  function resolveSessionWorkspace(sessionId?: string): string {
    if (!sessionId?.trim()) return workspaceDir;
    return resolve(workspaceDir, sanitizeSessionSegment(sessionId));
  }

  app.get('/api/workspace/files', async (c) => {
    const sessionId = c.req.query('sessionId');
    const targetDir = resolveSessionWorkspace(sessionId);
    if (!existsSync(targetDir)) {
      return c.json({ files: [] });
    }
    const entries = await readdir(targetDir, { withFileTypes: true });
    const files: Array<{ name: string; sizeBytes: number; modifiedAt: string }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const info = await stat(resolve(targetDir, entry.name));
      files.push({
        name: entry.name,
        sizeBytes: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    return c.json({ files });
  });

  app.post('/api/workspace/upload', async (c) => {
    const sessionId = c.req.query('sessionId');
    const formData = await c.req.formData().catch(() => null);
    if (!formData) {
      return c.json({ error: 'Expected multipart/form-data with a "file" field.' }, 400);
    }

    const uploaded = formData.get('file');
    if (!(uploaded instanceof File)) {
      return c.json({ error: 'Missing "file" upload field.' }, 400);
    }

    if (uploaded.size > MAX_UPLOAD_BYTES) {
      return c.json({ error: 'File exceeds maximum allowed size of 25 MB.' }, 413);
    }

    const safeName = basename(uploaded.name).replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext = extname(safeName).toLowerCase();
    if (!safeName || !ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      return c.json(
        {
          error: `Unsupported file type "${ext || 'unknown'}". Allowed: .pdf, .md, .txt, .json, .csv`,
        },
        400,
      );
    }

    const targetDir = resolveSessionWorkspace(sessionId);
    mkdirSync(targetDir, { recursive: true });
    const bytes = Buffer.from(await uploaded.arrayBuffer());
    await writeFile(resolve(targetDir, safeName), bytes);

    return c.json({
      file: {
        name: safeName,
        sizeBytes: bytes.byteLength,
      },
    }, 201);
  });

  app.delete('/api/workspace/files/:name', async (c) => {
    const sessionId = c.req.query('sessionId');
    const rawName = c.req.param('name');
    const safeName = basename(rawName);
    if (!safeName || safeName !== rawName || safeName.startsWith('.')) {
      return c.json({ error: 'Invalid filename.' }, 400);
    }

    const targetPath = resolve(resolveSessionWorkspace(sessionId), safeName);
    if (!existsSync(targetPath)) {
      return c.json({ error: `File "${safeName}" not found.` }, 404);
    }

    await unlink(targetPath);
    return c.json({ ok: true });
  });

  // --- Shared SSE Run Stream Helper ---

  function streamGeneratorToSse(
    c: Parameters<typeof streamSSE>[0],
    params: {
      runId: string;
      sessionId: string;
      sessionTitle: string;
      guard: LocalGuard;
      state: AgentRunState;
      priorExternalBytes: number;
      generator: AsyncGenerator<RuntimeEvent>;
      abortController: AbortController;
      rollbackMessageCount?: number;
    },
  ) {
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => {
        params.abortController.abort();
      });

      await stream.writeSSE({
        event: 'run_meta',
        data: JSON.stringify({ runId: params.runId, sessionId: params.sessionId }),
      });

      let pausedForApproval = false;

      try {
        for await (const event of params.generator) {
          // Persist all structural trace events to SQLite (skip noisy per-token chunks)
          if (event.type !== 'token_delta') {
            db.appendEvent(params.runId, params.sessionId, event);
          }

          if (event.type === 'approval_required') {
            pausedForApproval = true;
            const totalExternal = params.priorExternalBytes + params.guard.externalBytesSent;
            db.upsertSession({
              id: params.sessionId,
              title: params.sessionTitle,
              privacyMode: params.guard.privacyMode,
              state: params.state,
              externalBytesSent: totalExternal,
            });
            db.updateRunStatus(params.runId, 'awaiting_approval', params.state.pendingApproval);
          } else if (event.type === 'run_end') {
            const totalExternal = params.priorExternalBytes + params.guard.externalBytesSent;
            db.upsertSession({
              id: params.sessionId,
              title: params.sessionTitle,
              privacyMode: params.guard.privacyMode,
              state: params.state,
              externalBytesSent: totalExternal,
            });
            db.updateRunStatus(params.runId, 'completed');
          }

          await stream.writeSSE({
            event: 'runtime',
            data: JSON.stringify(event),
          });
        }

        if (!pausedForApproval) {
          const totalExternal = params.priorExternalBytes + params.guard.externalBytesSent;
          db.upsertSession({
            id: params.sessionId,
            title: params.sessionTitle,
            privacyMode: params.guard.privacyMode,
            state: params.state,
            externalBytesSent: totalExternal,
          });
        }
      } catch (err) {
        if (params.rollbackMessageCount !== undefined) {
          params.state.messages.length = params.rollbackMessageCount;
        }
        const totalExternal = params.priorExternalBytes + params.guard.externalBytesSent;
        db.upsertSession({
          id: params.sessionId,
          title: params.sessionTitle,
          privacyMode: params.guard.privacyMode,
          state: params.state,
          externalBytesSent: totalExternal,
        });
        db.updateRunStatus(params.runId, 'failed');

        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify({
            message: err instanceof Error ? err.message : String(err),
          }),
        });
      }
    });
  }

  // --- Start Run (SSE) ---

  app.post('/api/runs/stream', async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    const parsed = StartRunRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid run request', details: parsed.error.issues },
        400,
      );
    }

    const req = parsed.data;
    const requestedMode: PrivacyMode = req.privacyMode ?? config.defaultPrivacyMode;

    const existing = db.getSession(req.sessionId);
    const guard = new LocalGuard(existing?.privacyMode ?? requestedMode, options.baseFetch);
    if (existing && req.privacyMode) {
      try {
        guard.setPrivacyMode(req.privacyMode);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          403,
        );
      }
    }

    const state: AgentRunState = existing?.state ?? createInitialRunState();
    const sessionTitle =
      existing && existing.title !== 'New Session'
        ? existing.title
        : deriveSessionTitle(req.prompt);
    const priorExternalBytes = existing?.externalBytesSent ?? 0;

    db.upsertSession({
      id: req.sessionId,
      title: sessionTitle,
      privacyMode: guard.privacyMode,
      state,
      externalBytesSent: priorExternalBytes,
    });

    const budget = { ...config.defaultBudget, ...req.budget };
    const runId = randomUUID();
    db.createRun({
      id: runId,
      sessionId: req.sessionId,
      status: 'running',
      localProfile: req.localProfile,
      cloudProfile: req.cloudProfile,
      localProviderOverride: req.localProviderOverride,
      budget,
    });

    const router = new ModelRouter({ config, guard, env });
    const contextManager = new ContextManager({
      config: config.context,
      spilloverDir,
      router,
    });

    const abortController = new AbortController();
    const runner = new AgentRunner({
      router,
      guard,
      tools: scopeToolsToSession(tools, req.sessionId),
      budget,
      localProfile: req.localProfile,
      cloudProfile: req.cloudProfile,
      localProviderOverride: req.localProviderOverride,
      signal: abortController.signal,
      ...contextManager.createRunnerHooks(),
    });

    const previousMessageCount = state.messages.length;
    return streamGeneratorToSse(c, {
      runId,
      sessionId: req.sessionId,
      sessionTitle,
      guard,
      state,
      priorExternalBytes,
      generator: runner.run(req.prompt, state),
      abortController,
      rollbackMessageCount: previousMessageCount,
    });
  });

  // --- Durable HITL & MRTR Approval Resume (SSE) ---

  app.post('/api/runs/:id/approve', async (c) => {
    const runId = c.req.param('id');
    const rawBody = await c.req.json().catch(() => null);
    const parsed = ApproveToolRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid approval payload', details: parsed.error.issues },
        400,
      );
    }

    const run = db.getRun(runId);
    if (!run || run.status !== 'awaiting_approval' || !run.pendingApproval) {
      return c.json({ error: `Run "${runId}" is not awaiting approval.` }, 404);
    }

    if (run.pendingApproval.callId !== parsed.data.callId) {
      return c.json(
        {
          error: `callId mismatch: expected "${run.pendingApproval.callId}", got "${parsed.data.callId}".`,
        },
        409,
      );
    }

    const session = db.getSession(run.sessionId);
    if (!session) {
      return c.json({ error: `Session "${run.sessionId}" not found.` }, 404);
    }

    const state = session.state;
    state.pendingApproval = run.pendingApproval;
    db.updateRunStatus(runId, 'running');

    const guard = new LocalGuard(session.privacyMode, options.baseFetch);
    const router = new ModelRouter({ config, guard, env });
    const contextManager = new ContextManager({
      config: config.context,
      spilloverDir,
      router,
    });

    const abortController = new AbortController();
    const runner = new AgentRunner({
      router,
      guard,
      tools: scopeToolsToSession(tools, session.id),
      budget: run.budget,
      localProfile: run.localProfile,
      cloudProfile: run.cloudProfile,
      localProviderOverride: run.localProviderOverride,
      signal: abortController.signal,
      ...contextManager.createRunnerHooks(),
    });

    return streamGeneratorToSse(c, {
      runId,
      sessionId: session.id,
      sessionTitle: session.title,
      guard,
      state,
      priorExternalBytes: session.externalBytesSent,
      generator: runner.resumeAfterApproval(state, {
        approved: parsed.data.approved,
        reason: parsed.data.reason,
        inputResponses: parsed.data.inputResponses,
      }),
      abortController,
    });
  });

  // In production (`pnpm build && pnpm start`), serve the compiled Vite SPA from Hono on one port.
  const webDistDir =
    options.staticWebDir ?? resolve(import.meta.dirname, '../../web/dist');
  if (existsSync(webDistDir)) {
    app.use('/*', serveStatic({ root: webDistDir }));
    app.get('*', (c) => {
      if (c.req.path.startsWith('/api/')) {
        return c.json({ error: 'Not found' }, 404);
      }
      const indexHtml = resolve(webDistDir, 'index.html');
      if (existsSync(indexHtml)) {
        return c.html(readFileSync(indexHtml, 'utf-8'));
      }
      return c.notFound();
    });
  }

  return app;
}

export type AppType = ReturnType<typeof createApp>;
