import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { McpHostManager } from '@agam/mcp';
import {
  AgentRunner,
  ContextManager,
  createInitialRunState,
  InMemoryToolRegistry,
  ModelRouter,
  LocalGuard,
  LocalModeViolationError,
  type AgentRunState,
  type ToolExecutor,
} from '@agam/runtime';
import {
  AgamConfigSchema,
  McpConfigSchema,
  PrivacyModeSchema,
  StartRunRequestSchema,
  type AgamConfig,
  type McpConfig,
  type PrivacyMode,
} from '@agam/shared';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

interface InMemorySession {
  guard: LocalGuard;
  state: AgentRunState;
}

export interface CreateAppOptions {
  config?: AgamConfig;
  tools?: ToolExecutor;
  mcpHost?: McpHostManager;
  baseFetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  staticWebDir?: string;
}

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

export function createApp(options: CreateAppOptions = {}) {
  const config = options.config ?? loadDefaultConfig();
  const env = options.env ?? process.env;
  const tools = options.tools ?? options.mcpHost ?? createDefaultDemoTools();
  const sessions = new Map<string, InMemorySession>();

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

  app.delete('/api/sessions/:id', (c) => {
    const id = c.req.param('id');
    sessions.delete(id);
    return c.json({ ok: true });
  });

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

    let session = sessions.get(req.sessionId);
    if (!session) {
      session = {
        guard: new LocalGuard(requestedMode, options.baseFetch),
        state: createInitialRunState(),
      };
      sessions.set(req.sessionId, session);
    } else if (req.privacyMode) {
      try {
        session.guard.setPrivacyMode(req.privacyMode);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          403,
        );
      }
    }

    const activeSession = session;
    const budget = { ...config.defaultBudget, ...req.budget };
    const router = new ModelRouter({ config, guard: activeSession.guard, env });
    const contextManager = new ContextManager({
      config: config.context,
      spilloverDir: resolve(findRepoRoot(), '.agam/tmp'),
      router,
    });

    return streamSSE(c, async (stream) => {
      const abortController = new AbortController();
      stream.onAbort(() => {
        abortController.abort();
      });

      const runner = new AgentRunner({
        router,
        guard: activeSession.guard,
        tools,
        budget,
        localProfile: req.localProfile,
        cloudProfile: req.cloudProfile,
        localProviderOverride: req.localProviderOverride,
        signal: abortController.signal,
        ...contextManager.createRunnerHooks(),
      });

      const previousMessageCount = activeSession.state.messages.length;
      try {
        for await (const event of runner.run(req.prompt, activeSession.state)) {
          await stream.writeSSE({
            event: 'runtime',
            data: JSON.stringify(event),
          });
        }
      } catch (err) {
        // Roll back partial turn messages so a failed LLM call never breaks role alternation
        activeSession.state.messages.length = previousMessageCount;
        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify({
            message: err instanceof Error ? err.message : String(err),
          }),
        });
      }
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
