import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import {
  AgentRunner,
  createInitialRunState,
  InMemoryToolRegistry,
  ModelRouter,
  ZeroLeakGuard,
  type AgentRunState,
  type ToolExecutor,
} from '@agam/runtime';
import {
  AgamConfigSchema,
  StartRunRequestSchema,
  type AgamConfig,
  type PrivacyMode,
} from '@agam/shared';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

interface InMemorySession {
  guard: ZeroLeakGuard;
  state: AgentRunState;
}

export interface CreateAppOptions {
  config?: AgamConfig;
  tools?: ToolExecutor;
  baseFetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  staticWebDir?: string;
}

export function loadDefaultConfig(): AgamConfig {
  const candidates = [
    resolve(process.cwd(), 'agam.config.json'),
    resolve(import.meta.dirname, '../../../agam.config.json'),
  ];
  const configPath = candidates.find((p) => existsSync(p));
  if (!configPath) {
    throw new Error('Could not locate agam.config.json in workspace root.');
  }
  return AgamConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf-8')));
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
  const tools = options.tools ?? createDefaultDemoTools();
  const sessions = new Map<string, InMemorySession>();

  const app = new Hono();

  app.get('/api/health', (c) => c.json({ ok: true }));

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
        guard: new ZeroLeakGuard(requestedMode, options.baseFetch),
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
      });

      try {
        for await (const event of runner.run(req.prompt, activeSession.state)) {
          await stream.writeSSE({
            event: 'runtime',
            data: JSON.stringify(event),
          });
        }
      } catch (err) {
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
