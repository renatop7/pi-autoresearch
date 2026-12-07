import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { projectLog } from '../../extensions/pi-autoresearch/projection.ts';
import { sessionFilePath } from '../../extensions/pi-autoresearch/paths.ts';
import { AutoresearchHost } from './host.mjs';
import { hookEvent, hookOutput } from './hooks.mjs';
import { readCheckpoint, workspaceFor } from './workspace.mjs';

const host = new AutoresearchHost();
const errorText = (error) => error instanceof Error ? error.message : String(error);
const hostNames = ['claude', 'codex', 'antigravity'];

async function stdinJson() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error('Hook payload exceeded 8 MiB.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function serve() {
  const server = new Server({ name: 'autoresearch', version: __AUTORESEARCH_VERSION__ }, {
    capabilities: { tools: {} },
    instructions: 'Autoresearch manages optimization experiments in a user-selected dedicated Git worktree. Use the bundled skills and the real experiment tools; never fabricate results or alter the workload for a misleading win. Workspace is the absolute active project path.',
  });
  const running = new Set();
  const shutdown = new AbortController();
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: host.toolList() }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const token = params._meta?.progressToken;
    let progress = 0;
    const operation = host.call(params.name, params.arguments ?? {}, {
      signal: AbortSignal.any([extra.signal, shutdown.signal]),
      update: token === undefined ? undefined : (update) => {
        // Only report bounded progress metadata; raw benchmark output stays
        // in the full log and the bounded final result, as on Pi.
        const elapsed = update.details?.elapsed;
        if (!elapsed) return;
        progress += 1;
        void extra.sendNotification({ method: 'notifications/progress', params: {
          progressToken: token, progress, message: `Benchmark running (${elapsed})`,
        } }).catch(() => {});
      },
    });
    running.add(operation);
    try {
      const value = await operation;
      const structuredContent = Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
      return { content: [{ type: 'text', text: value.text || 'OK' }], structuredContent };
    } catch (error) {
      return { content: [{ type: 'text', text: errorText(error) }], isError: true };
    } finally {
      running.delete(operation);
    }
  });
  server.onclose = () => {
    shutdown.abort();
    void Promise.allSettled([...running]).then(() => host.close()).catch((error) => console.error(errorText(error)));
  };
  await server.connect(new StdioServerTransport());
  // Some clients close stdin instead of sending MCP cancellation.
  process.stdin.once('end', () => { void server.close(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void server.close(); });
}

function statusLine(input) {
  const workspace = input.workspace?.current_dir ?? input.cwd;
  if (!workspace) return '';
  const ws = workspaceFor(workspace);
  const phase = readCheckpoint(ws)?.cursor.loop.phase;
  if (!phase || phase === 'off') return '';
  const log = sessionFilePath(ws.workDir, 'log');
  const view = projectLog(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  const best = view.best ? ` · best ${view.primary.name} ${view.best.metric}${view.primary.unit ? ` ${view.primary.unit}` : ''}` : '';
  return `Autoresearch ${phase} · ${view.counts.total} runs${best}`.replace(/[\x00-\x1f\x7f\x80-\x9f]/g, '');
}

async function main([mode = 'mcp', ...argv]) {
  if (mode === 'mcp' && argv.length === 0) return serve();
  if (mode === 'hook' && hostNames.includes(argv[0])) {
    const event = hookEvent(argv[0], await stdinJson());
    const output = event ? await host.lifecycle(event.workspace, event) : {};
    console.log(JSON.stringify(hookOutput(argv[0], event, output)));
    return;
  }
  if (mode === 'statusline') {
    const line = statusLine(await stdinJson());
    if (line) console.log(line);
    return;
  }
  if (mode === 'control') {
    const [workspace, ...action] = argv;
    const output = await host.call('autoresearch', { workspace, action: action.join(' ') });
    console.log(output.text);
    // The loopback dashboard lives until this process receives Ctrl-C.
    return;
  }
  throw new Error('Usage: autoresearch [mcp | hook <harness> | statusline | control <absolute-workspace> <action>]');
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`autoresearch: ${errorText(error)}\n`);
  process.exitCode = 1;
}