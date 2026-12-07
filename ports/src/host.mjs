import fs from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import extension from '../../extensions/pi-autoresearch/index.ts';
import { ensureAutoGitExcluded } from '../../extensions/pi-autoresearch/session-log.ts';
import { sessionFilePath } from '../../extensions/pi-autoresearch/paths.ts';
import { listHistory, restoreHistory, saveHistory } from './history.mjs';
import { autoresearchSummaryPathsFor, buildAutoresearchCompactionSummary } from '../../extensions/pi-autoresearch/compaction.ts';
import { exec, inWorkspace, readCheckpoint, requestCancel, saveCheckpoint, workspaceFor, WorkspaceBusy } from './workspace.mjs';

const BENCHMARK_RULE = 'Be careful not to overfit to the benchmarks and do not cheat on the benchmarks.';
const ACTIVATION = 'pi-autoresearch.activation';
const THEME = { fg: (_color, text) => text, bold: (text) => text };
const STRATEGY = Type.Union([Type.Literal('geomean'), Type.Literal('pareto')]);
const DIRECTION = Type.Union([Type.Literal('higher'), Type.Literal('lower')]);
const METRIC_KEY = Type.String({ pattern: /^(?!(?:__proto__|constructor|prototype)$)[\w.µ]+$/.source });
const OPTIONAL_COMPACT = Type.Optional(Type.Union([Type.Number({ minimum: 0 }), Type.Literal(false)]));
const ConfigPatch = Type.Object({
  selectionStrategy: Type.Optional(STRATEGY),
  maxRegressionPercent: Type.Optional(Type.Union([Type.Number({ minimum: 0 }), Type.Null()])),
  objectiveWeights: Type.Optional(Type.Record(METRIC_KEY, Type.Number({ minimum: 0 }), { additionalProperties: false })),
  objectiveDirections: Type.Optional(Type.Record(METRIC_KEY, DIRECTION, { additionalProperties: false })),
  experimentTimeGoalSeconds: Type.Optional(Type.Number({ minimum: 1 })),
  maxIterations: Type.Optional(Type.Integer({ minimum: 1 })),
  compactEvery: OPTIONAL_COMPACT,
  compactAtPercent: OPTIONAL_COMPACT,
  compactAtTokens: OPTIONAL_COMPACT,
}, { additionalProperties: false });
const Control = Type.Object({
  action: Type.Optional(Type.String({ description: 'help | create <goal> | <goal> | on | pause | resume | off | clear | finalize | dashboard | export | config | summary | status | checkpoint <name> | checkpoints | restore <name>' })),
  config: Type.Optional(ConfigPatch),
});

function portText(text) {
  return text.replaceAll("Pi's session tree", 'the worktree JSONL log')
    .replaceAll('Pi session tree', 'the worktree JSONL log')
    .replaceAll('Pi session logging', 'worktree JSONL logging')
    .replaceAll('Pi\'s session branch (or `.auto/log.jsonl`)', '`.auto/log.jsonl`')
    .replaceAll('Pi session log', 'worktree experiment log');
}

function makeEngine() {
  const events = new Map(), tools = new Map(), commands = new Map();
  const active = new Set();
  let env;
  const api = {
    on: (event, handler) => events.set(event, handler),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command.handler),
    registerShortcut() {},
    getActiveTools: () => [...active],
    setActiveTools(names) { active.clear(); for (const name of names) active.add(name); },
    appendEntry(type, data) { if (type === ACTIVATION) env.activation = data; },
    sendUserMessage: (text) => env.messages.push(text),
    exec,
  };
  const core = extension(api, { openBrowser: false, watchDashboard: true, shortcuts: false });
  return { events, tools, commands, active, core, use: (next) => { env = next; } };
}

function context(ws, signal, checkpoint) {
  const env = { activation: checkpoint?.activation, messages: [], notices: [] };
  const branch = () => env.activation ? [{ type: 'custom', customType: ACTIVATION, data: env.activation }] : [];
  const ctx = {
    cwd: ws.cwd,
    signal,
    mode: 'rpc',
    hasUI: false,
    // Hooks run at a clean/settled boundary. The MCP cancellation signal, not
    // the Pi agent abort API, owns in-flight subprocess cancellation here.
    isIdle: () => true,
    waitForIdle: async () => {},
    abort() {},
    sessionManager: { getSessionId: () => ws.workDir, getBranch: branch, getEntries: branch },
    ui: { notify: (message) => env.notices.push(message) },
  };
  return { env, ctx };
}

function guidance(ws) {
  return [
    'Autoresearch mode is active. Use experiment_set once to configure a goal and metric(s), and experiment for each attempt. Do not write experiment records manually.',
    `Workspace argument: ${ws.cwd}. Effective benchmark directory: ${ws.workDir}.`,
    `Read ${sessionFilePath(ws.workDir, 'prompt')} at startup and after compaction when it exists.`,
    'Only continue while in active mode. Stop on max iterations, pause, cancellation, or unrecoverable errors. Follow scope and correctness checks. ' + BENCHMARK_RULE,
  ].join('\n');
}

function messagesFor(env) {
  return [...env.notices, ...env.messages.map((message) => message
    .replace(/^\/skill:autoresearch-create\b/, 'Load and follow the bundled autoresearch-create skill.')
    .replace(/^\/skill:autoresearch-finalize\b/, 'Load and follow the bundled autoresearch-finalize skill.'))];
}

function result(text, extra = {}) {
  return { text, ...extra };
}

function withWorkspaceSchema(schema) {
  return { ...schema,
    properties: { workspace: { type: 'string', description: 'Absolute path of the active project (before any .auto/config.json workingDir override).' }, ...schema.properties },
    required: ['workspace', ...(schema.required ?? [])],
    additionalProperties: false,
  };
}

async function requireGitWorktree(ws) {
  const root = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: ws.workDir, timeout: 5000 });
  if (root.code !== 0 || fs.realpathSync(root.stdout.trim()) !== ws.workDir) {
    throw new Error('Run experiments from the root of a dedicated Git worktree (or set workingDir to that root).');
  }
  const tracked = await exec('git', ['ls-files', '--', '.auto'], { cwd: ws.workDir, timeout: 5000 });
  if (tracked.code !== 0 || tracked.stdout.trim()) {
    throw new Error('The .auto/ directory must not be tracked or staged. Use a clean research worktree.');
  }
  if (!ensureAutoGitExcluded(ws.workDir)) throw new Error('Could not exclude .auto/ from Git.');
}

export class AutoresearchHost {
  #engines = new Map();
  #specs;

  async close() {
    for (const [workDir, engine] of this.#engines) {
      const { env, ctx } = context({ cwd: workDir, workDir }, undefined, undefined);
      engine.use(env);
      await engine.events.get('session_shutdown')?.({}, ctx);
    }
    this.#engines.clear();
  }

  toolList() {
    if (this.#specs) return this.#specs;
    const { tools } = makeEngine();
    const experimentTools = [...tools.values()].map(({ name, description, parameters, annotations }) => ({
      name, description: portText(description), inputSchema: withWorkspaceSchema(parameters), annotations,
    }));
    return this.#specs = [...experimentTools, {
      name: 'autoresearch',
      description: 'Manage the local autoresearch loop: start, pause, resume, clear, finalize, dashboard/export, config/status/summary, or checkpoint/restore worktree history. Start, clear, and restore only with user intent.',
      inputSchema: withWorkspaceSchema(Control),
      annotations: { destructiveHint: true, openWorldHint: false },
    }];
  }

  async #session(ws, options, fn) {
    return inWorkspace(ws, options, async (signal) => {
      const saved = readCheckpoint(ws);
      if (!saved && options.existingOnly) return {};
      let engine = this.#engines.get(ws.workDir);
      if (!engine) {
        engine = makeEngine();
        this.#engines.set(ws.workDir, engine);
      }
      const { env, ctx } = context(ws, signal, saved);
      engine.use(env);
      const emit = async (name, data = {}) => engine.events.get(name)?.(data, ctx);
      await emit('session_start');
      if (saved) engine.core.restoreCheckpoint(ctx, saved.cursor);
      const session = { engine, emit, ctx, env, owner: saved?.owner, persist: !!saved };
      try {
        signal.throwIfAborted();
        return await fn(session);
      } finally {
        if (options.cancelable && signal.aborted) await emit('agent_settled', { aborted: true });
        if (session.persist) {
          // Do not recreate .auto after it was explicitly deleted during an attempt.
          const cursor = engine.core.checkpoint(ctx);
          if (cursor.loop.phase !== 'off' || fs.existsSync(ws.file)) {
            saveCheckpoint(ws, { activation: env.activation, cursor, owner: session.owner });
          }
        }
      }
    });
  }

  async call(name, args, { signal, update } = {}) {
    const spec = this.toolList().find((entry) => entry.name === name);
    if (!spec) throw new Error(`Unknown tool: ${name}`);
    if (!Value.Check(spec.inputSchema, args)) {
      const issue = Value.Errors(spec.inputSchema, args).next().value;
      throw new Error(`Invalid ${name} arguments${issue?.path ? ` at ${issue.path}` : ''}: ${issue?.message ?? 'check the tool schema'}`);
    }
    const { workspace, ...params } = args;
    const ws = workspaceFor(workspace);
    const action = params.action?.trim() ?? 'help';
    const verb = action.toLowerCase();
    if (name === 'autoresearch' && (verb === 'pause' || verb === 'off') && requestCancel(ws)) {
      return result('Cancellation requested. The in-flight experiment will stop and leave the loop paused.');
    }
    return this.#session(ws, { signal, cancelable: name === 'experiment' }, async (session) => {
      const { engine, emit, ctx, env } = session;
      await emit('before_agent_start', { systemPromptOptions: { sections: {} } });
      if (name === 'autoresearch') {
        const cursor = () => engine.core.checkpoint(ctx).loop;
        const render = () => engine.core.dashboard(ctx, 110, THEME).join('\n');
        if (verb === 'status') return result(`${cursor().phase} · ${ws.workDir}\n${render()}`);
        if (verb === 'dashboard') return result(render());
        if (params.config !== undefined && verb !== 'config') throw new Error('Pass config only with action="config".');
        if (verb === 'summary') return result(this.#summary(ws));
        if (verb === 'checkpoints') return result(listHistory(ws).join('\n') || 'No saved checkpoints.');
        const history = /^(checkpoint|restore)(?:\s+(.*))?$/i.exec(action);
        if (history) {
          await requireGitWorktree(ws);
          const name = history[2] ?? '';
          if (history[1].toLowerCase() === 'checkpoint') return result(`Saved ${saveHistory(ws, name)}.`);
          const restored = restoreHistory(ws, name);
          await emit('session_start');
          await engine.commands.get('autoresearch')('pause', ctx);
          session.owner = undefined;
          session.persist = true;
          return result(`Restored ${name} (${restored.count} runs). ${restored.backup ? `Previous state saved as ${restored.backup}. ` : ''}The loop is paused; Git was not changed. Select the matching code before resuming.`, { mode: 'paused' });
        }
        if (verb === 'config') {
          const config = engine.core.config(ctx, params.config);
          return result(`Configuration in ${sessionFilePath(ws.cwd, 'config')}:\n${JSON.stringify(config, null, 2)}`);
        }
        await engine.commands.get('autoresearch')(action, ctx);
        const readOnly = ['export', '', 'help', '-h', '--help'].includes(verb);
        if (!readOnly) session.persist = true;
        const terminal = ['pause', 'off', 'clear', 'finalize'].includes(verb);
        if (!readOnly && !terminal && cursor().phase === 'on') {
          // Explicit start/resume lets a fresh host conversation claim this worktree.
          session.owner = undefined;
          env.messages.push(guidance(ws));
        }
        const help = readOnly && verb !== 'export' ? '\n\nPortable actions: status, summary, checkpoint <name>, checkpoints, restore <name>. Dashboard is textual; export serves the live browser dashboard.' : '';
        return result(messagesFor(env).join('\n') + help, { mode: cursor().phase });
      }

      if (name === 'experiment') {
        if (!engine.active.has(name)) throw new Error('Autoresearch is off. Start or resume it first.');
        await requireGitWorktree(ws);
      }
      session.persist = true;
      const output = await engine.tools.get(name).execute('portable', params, ctx.signal, update, ctx);
      const details = output.details ?? {};
      const text = [...output.content.map((part) => part.text), ...messagesFor(env)].filter(Boolean).join('\n\n');
      return result(portText(text), {
        ...(name === 'experiment' ? { logged: !!details.logged, status: details.experiment?.status, fullOutputPath: details.fullOutputPath } : {}),
        mode: engine.core.checkpoint(ctx).loop.phase,
      });
    });
  }

  #summary(ws) {
    return buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(ws.workDir))
      .replace('The conversation history was discarded; the persisted autoresearch state below is the source of truth.',
        'The persisted autoresearch state below is the source of truth.');
  }

  async lifecycle(workspace, event) {
    const ws = workspaceFor(workspace);
    if (!fs.existsSync(ws.file)) {
      if (event.type === 'interrupt') requestCancel(ws);
      return {};
    }
    const sameOwner = (owner) => !owner || owner === event.owner;
    if (event.type === 'interrupt' && sameOwner(readCheckpoint(ws)?.owner)) requestCancel(ws);
    try {
      return await this.#session(ws, { existingOnly: true }, async (session) => {
        const { engine, emit, ctx, env } = session;
        if (!sameOwner(session.owner)) return {};
        const state = () => engine.core.checkpoint(ctx).loop;
        if (event.type === 'interrupt' || event.type === 'failure') {
          await emit('agent_before_settle', { outcome: event.type === 'failure' ? 'error' : 'aborted', entries: [] });
          await emit('agent_settled', { aborted: event.type === 'interrupt' });
        } else if (event.type === 'compact') {
          await emit('session_compact', { reason: event.manual ? 'manual' : 'threshold', willRetry: !event.manual });
          if (state().phase === 'on') return { context: `${guidance(ws)}\n\n${this.#summary(ws).slice(0, 7500)}` };
        } else if (event.type === 'context') {
          // A host restart is not an experiment boundary: don't count idle
          // time or let a run from the previous process trigger continuation.
          if (event.start) await emit('session_start');
          await emit('before_agent_start', { systemPromptOptions: { sections: {} } });
          if (state().phase === 'on') {
            session.owner = event.owner;
            return { context: guidance(ws) };
          }
        } else if (event.type === 'stop') {
          const boundary = { outcome: 'completed', entries: [] };
          const next = await emit('turn_end', boundary) ?? await emit('agent_before_settle', boundary);
          if (next?.continue) {
            session.owner = event.owner;
            const content = next.entries.map((entry) => entry.type === 'compaction' ? this.#summary(ws).slice(0, 7500) : entry.content).filter(Boolean).join('\n\n');
            return { continuation: `${content}\n\n${guidance(ws)}`.trim() };
          }
          await emit('agent_settled', { aborted: false });
        }
        return { notice: messagesFor(env).join('\n') || undefined };
      });
    } catch (error) {
      // Hooks never start another iteration while the worktree is locked.
      if (error instanceof WorkspaceBusy) return {};
      throw error;
    }
  }
}