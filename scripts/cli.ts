import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { AgamConfigSchema } from '@agam/shared';
import {
  AgentRunner,
  createInitialRunState,
  InMemoryToolRegistry,
  ModelRouter,
  ZeroLeakGuard,
} from '@agam/runtime';

/**
 * Minimal CLI harness to watch Agam's AgentRunner stream RuntimeEvents live
 * directly against your local LM Studio / Ollama server — no web server needed.
 *
 * Usage:
 *   pnpm cli "What is the current local time?"
 *   AGAM_LOCAL_MODEL="qwen/qwen3-8b" pnpm cli "Explain loopback hosts in 2 sentences"
 */
async function main() {
  const prompt = process.argv.slice(2).join(' ').trim();
  if (!prompt) {
    console.error('Usage: pnpm cli "<your prompt>"');
    process.exit(1);
  }

  const configPath = resolve(import.meta.dirname, '../agam.config.json');
  const config = AgamConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf-8')));

  const guard = new ZeroLeakGuard(config.defaultPrivacyMode);
  const router = new ModelRouter({ config, guard });

  // Built-in demo read-only tool until Step 5 wires up the real localDocsServer
  const tools = new InMemoryToolRegistry().register({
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

  const runner = new AgentRunner({
    router,
    guard,
    tools,
    budget: config.defaultBudget,
  });

  const state = createInitialRunState();
  const rl = createInterface({ input, output });

  try {
    let stream = runner.run(prompt, state);

    while (true) {
      let pausedForApproval = false;

      for await (const event of stream) {
        switch (event.type) {
          case 'step_start':
            console.log(`\n[step ${event.step}] route=${event.route} model=${event.model}`);
            break;
          case 'token_delta':
            process.stdout.write(event.text);
            break;
          case 'tool_call':
            console.log(`\n[tool_call] ${event.server}__${event.name}(${JSON.stringify(event.args)})`);
            break;
          case 'tool_result':
            console.log(
              `[tool_result] ok=${event.ok} (${event.durationMs}ms) ${JSON.stringify(event.output)}`,
            );
            break;
          case 'approval_required': {
            console.log(
              `\n[approval_required] ${event.server}__${event.name} args=${JSON.stringify(event.args)}`,
            );
            const answer = (await rl.question('Approve tool execution? (y/N): ')).trim().toLowerCase();
            pausedForApproval = true;
            stream = runner.resumeAfterApproval(state, { approved: answer === 'y' || answer === 'yes' });
            break;
          }
          case 'compaction':
            console.log(`\n[compaction] ${event.tokensBefore} -> ${event.tokensAfter} tokens`);
            break;
          case 'run_end':
            console.log(
              `\n\n[run_end] reason=${event.reason} totalTokens=${event.totalTokens} externalBytesSent=${event.externalBytesSent}`,
            );
            break;
        }
      }

      if (!pausedForApproval) break;
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('\n[cli error]', err instanceof Error ? err.message : err);
  process.exit(1);
});
