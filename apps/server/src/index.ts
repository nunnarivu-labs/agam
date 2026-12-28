import { serve } from '@hono/node-server';
import { createApp } from './app.js';

const port = Number(process.env.PORT ?? 3001);
const app = createApp();

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Agam server listening on http://localhost:${info.port}`);
});

function shutdown(signal: string) {
  console.log(`\nReceived ${signal}, shutting down Agam server...`);
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
