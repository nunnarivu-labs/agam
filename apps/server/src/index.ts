import { resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { McpHostManager } from '@agam/mcp';
import { createApp, findRepoRoot, loadDefaultConfig, loadDefaultMcpConfig } from './app.js';
import { AgamDb } from './db.js';

async function main() {
  const port = Number(process.env.PORT ?? 3001);
  const repoRoot = findRepoRoot();
  const config = loadDefaultConfig();
  const mcpConfig = loadDefaultMcpConfig();
  const workspaceDir = resolve(repoRoot, config.workspaceDir);
  const spilloverDir = resolve(repoRoot, '.agam/tmp');
  const dbPath = resolve(repoRoot, '.agam/agam.sqlite');

  const db = new AgamDb(dbPath);
  const mcpHost = new McpHostManager({
    defaultCwd: repoRoot,
    defaultEnv: {
      AGAM_WORKSPACE_DIR: workspaceDir,
      AGAM_SPILLOVER_DIR: spilloverDir,
    },
  });

  await mcpHost.connectAll(mcpConfig);
  const statuses = mcpHost.getStatuses(config.defaultPrivacyMode);
  for (const s of statuses) {
    if (s.connected) {
      console.log(`[mcp] connected "${s.id}" (${s.transport}, ${s.toolCount} tools)`);
    } else if (s.error) {
      console.warn(`[mcp] failed "${s.id}": ${s.error}`);
    }
  }

  const app = createApp({ config, mcpHost, db, workspaceDir, spilloverDir });
  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(`Agam server listening on http://localhost:${info.port}`);
  });

  let closing = false;
  async function shutdown(signal: string) {
    if (closing) return;
    closing = true;
    console.log(`\nReceived ${signal}, shutting down Agam server, SQLite & MCP child processes...`);
    await mcpHost.close();
    db.close();
    server.close(() => {
      process.exit(0);
    });
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start Agam server:', err);
  process.exit(1);
});
