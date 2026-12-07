import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const donors = ['claude-code', 'codex', 'antigravity'];
const bundle = 'extensions/pi-autoresearch/host.mjs';
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const readLog = (work) => fs.readFileSync(path.join(work, '.auto/log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const runs = (work) => readLog(work).filter((entry) => entry.status);
const git = (work, ...args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim();

function setup(t) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'autoresearch-port-')));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  git(work, 'init', '-b', 'main');
  git(work, 'config', 'user.email', 'fixture@example.org');
  git(work, 'config', 'user.name', 'Autoresearch tests');
  git(work, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(work, 'workload.txt'), 'a\nb\nc\n');
  git(work, 'add', 'workload.txt');
  git(work, 'commit', '-m', 'fixture');
  return work;
}

function write(work, relative, contents, mode) {
  const dest = path.join(work, relative);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, contents, { mode });
}

async function connect(t, harness, workspace) {
  const root = path.join(dist, harness);
  const config = json(path.join(root, harness === 'antigravity' ? 'mcp_config.json' : '.mcp.json')).mcpServers.autoresearch;
  const args = config.args.map((arg) => arg.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, root));
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd: config.cwd ? path.resolve(root, config.cwd) : workspace });
  const client = new Client({ name: 'autoresearch-contract', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name, args = {}, options) => {
    const response = await client.callTool({ name, arguments: { workspace, ...args } }, undefined, options);
    return { ...response.structuredContent, text: response.content[0].text, isError: response.isError };
  };
  return { client, call, control: (action, config) => call('autoresearch', { action, ...(config ? { config } : {}) }) };
}

function hook(harness, workspace, event, fields = {}) {
  const dir = path.join(dist, harness);
  const anti = harness === 'antigravity';
  const hooks = json(path.join(dir, anti ? 'hooks.json' : 'hooks/hooks.json'));
  const command = anti ? hooks.autoresearch[event][0].command : hooks.hooks[event][0].hooks[0].command;
  const input = anti ? {
    hookEventName: event, cwd: workspace, conversationId: 'fixture',
    fullyIdle: true, terminationReason: 'NO_TOOL_CALL', ...fields,
  } : { hook_event_name: event, cwd: workspace, session_id: 'fixture', ...fields };
  const executed = spawnSync('bash', ['-c', command], {
    cwd: anti ? dir : workspace, env: { ...process.env, PLUGIN_ROOT: dir, CLAUDE_PLUGIN_ROOT: dir },
    input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(executed.status, 0, executed.stderr);
  return JSON.parse(executed.stdout);
}

for (const harness of donors) {
  test(`${harness}: bundled MCP, trusted continuation, restart and lifecycle`, async (t) => {
    const work = setup(t);
    const { client, call, control } = await connect(t, harness, work);
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), ['experiment_set', 'experiment', 'autoresearch']);
    assert.deepEqual(hook(harness, work, 'Stop'), {});
    assert.equal(fs.existsSync(path.join(work, '.auto')), false);
    assert.match((await call('experiment', { description: 'not activated', command: 'exit 8' })).text, /off/);
    assert.equal((await call('experiment_set', { max_iterations: 0 })).isError, true);
    assert.equal((await control('config', { workingDir: '/tmp' })).isError, true);
    assert.match((await control('create measure input size')).text, /bundled autoresearch-create/);
    write(work, '.auto/prompt.md', '# Keep fixed work; read original spec\n');
    write(work, '.auto/measure.sh', '#!/bin/bash\nset -eu\nprintf "METRIC bytes=%s\\n" "$(wc -c < workload.txt | tr -d \" \" )"\n', 0o700);
    const setupResult = await call('experiment_set', { name: 'fixture', metric_name: 'bytes', direction: 'lower' });
    assert.equal(setupResult.isError, undefined, setupResult.text);
    assert.deepEqual(hook(harness, work, 'Stop'), {}, 'configuration/chat is not progress');
    const measured = await call('experiment', { description: 'measure actual fixture bytes' });
    assert.equal(measured.status, 'keep', measured.text);
    assert.equal(runs(work)[0].metric, 6);
    const first = hook(harness, work, 'Stop');
    assert.equal(first.decision, harness === 'antigravity' ? 'continue' : 'block');
    assert.match(first.reason, /do not cheat on the benchmarks/);
    assert.deepEqual(hook(harness, work, 'Stop', { stop_hook_active: true, continuationActive: true }), {}, 'no new run means no repeated continuation');

    await client.close();
    const restarted = await connect(t, harness, work);
    assert.match((await restarted.control('status')).text, /on ·/);
    assert.match((await restarted.control('dashboard')).text, /fixture bytes/);
    assert.equal((await restarted.control('pause')).mode, 'paused');
    assert.deepEqual(hook(harness, work, 'Stop'), {});
    assert.equal((await restarted.control('resume')).mode, 'on');
    assert.equal(runs(work).length, 1);
    const finalized = await restarted.control('finalize');
    assert.equal(finalized.mode, 'off');
    assert.match(finalized.text, /bundled autoresearch-finalize/);
    assert.deepEqual(hook(harness, work, 'Stop'), {});
    assert.equal(git(work, 'ls-files', '--', '.auto'), '');
  });
}

test('experiment contract: checks, missing metrics, rollback refs, learnings, and limits', async (t) => {
  const work = setup(t);
  const { call, control } = await connect(t, 'claude-code', work);
  assert.equal((await call('experiment_set', { name: 'line count', metric_name: 'lines', max_iterations: 4 })).mode, 'on');
  write(work, '.auto/prompt.md', '# Scope\n');
  write(work, '.auto/config.json', JSON.stringify({ maxIterations: 4, hooks: { log: true }, compactEvery: 2 }));
  write(work, '.auto/measure.sh', '#!/bin/bash\nset -eu\necho "TIMING start read"\nprintf "METRIC lines=%s\\n" "$(grep -c . workload.txt)"\necho "TIMING end read"\n', 0o700);
  write(work, '.auto/hooks/before.sh', '#!/bin/bash\nprintf "Use the independent check next.\\n"\n', 0o700);
  write(work, '.auto/hooks/after.sh', '#!/bin/bash\nprintf "Inspect trial data.\\n"\n', 0o700);
  const bench = (description, args) => call('experiment', { description, ...args });
  assert.equal((await bench('custom command rejected', { command: 'printf "METRIC lines=1\\n"' })).logged, false);
  const baseline = await bench('baseline');
  assert.match(baseline.text, /independent check next/);
  assert.match(baseline.text, /Inspect trial data/);
  assert.match(fs.readFileSync(baseline.fullOutputPath, 'utf8'), /TIMING start read/);
  write(work, 'workload.txt', 'a\nb\nc\nd\n');
  const discard = await bench('regressed', { prev_learning: 'A/A count is stable', hypothesis: 'Try larger input' });
  assert.equal(discard.status, 'discard');
  assert.equal(git(work, 'status', '--porcelain'), '');
  assert.match(git(work, 'show-ref'), /refs\/autoresearch\/attempts\//);
  assert.equal(runs(work)[0].asi.learning, 'A/A count is stable');
  assert.equal(runs(work)[1].asi.hypothesis, 'Try larger input');
  const boundary = hook('claude-code', work, 'Stop');
  assert.equal(boundary.decision, 'block');
  assert.match(boundary.reason, /Autoresearch Compaction Summary/);
  assert.doesNotMatch(boundary.reason, /conversation history was discarded/);
  assert.deepEqual(hook('claude-code', work, 'Stop', { session_id: 'unrelated' }), {});

  write(work, '.auto/checks.sh', '#!/bin/bash\necho invalid-workload >&2\nexit 1\n');
  write(work, 'workload.txt', 'a\nb\n');
  const failed = await bench('correctness gate');
  assert.equal(failed.status, 'checks_failed');
  assert.match(failed.text, /invalid-workload/);
  assert.equal(fs.readFileSync(path.join(work, 'workload.txt'), 'utf8'), 'a\nb\nc\n');
  fs.unlinkSync(path.join(work, '.auto/checks.sh'));
  write(work, '.auto/measure.sh', '#!/bin/bash\necho missing-metric\n');
  write(work, 'workload.txt', 'a\n');
  const missing = await bench('malformed output');
  assert.equal(missing.logged, false);
  assert.equal(git(work, 'status', '--porcelain'), 'M workload.txt');
  write(work, '.auto/measure.sh', '#!/bin/bash\nprintf "METRIC lines=%s\\n" "$(grep -c . workload.txt)"\n');
  assert.equal((await bench('correct measured improvement', { revisits_run: 2 })).mode, 'paused');
  assert.equal(git(work, 'status', '--porcelain'), '');
  assert.deepEqual(runs(work).map((run) => run.status), ['keep', 'discard', 'checks_failed', 'keep']);
  assert.equal(runs(work)[3].asi.revisits_run, 2);
  assert.deepEqual(hook('claude-code', work, 'Stop'), {});
  assert.match((await bench('limit')).text, /Maximum experiments reached/);
  await call('experiment_set', { ignore_runs: [{ run: 2, reason: 'fixture invalid' }] });
  assert.ok(readLog(work).some((entry) => entry.type === 'ignore' && entry.run === 2));
  assert.match((await control('clear')).text, /Deleted/);
  assert.equal(fs.existsSync(path.join(work, '.auto/log.jsonl')), false);
  assert.match((await control('status')).text, /paused ·/);
});

test('full Pareto tracking and the same loopback HTML dashboard', async (t) => {
  const work = setup(t);
  const { call, control } = await connect(t, 'codex', work);
  const init = await call('experiment_set', { name: 'machine', strategy: 'pareto', objectives: [
    { name: 'bytes', direction: 'lower' }, { name: 'lines', direction: 'higher' },
  ] });
  assert.match(init.text, /full Pareto frontier/);
  write(work, '.auto/measure.sh', '#!/bin/bash\nset -eu\nprintf "METRIC bytes=%s\\nMETRIC lines=%s\\n" "$(wc -c < workload.txt | tr -d \" \")" "$(wc -l < workload.txt | tr -d \" \")"\n', 0o700);
  assert.equal((await call('experiment', { description: 'small baseline' })).status, 'keep');
  write(work, 'workload.txt', 'longer line\nb\nc\nd\n');
  assert.equal((await call('experiment', { description: 'more lines, more bytes' })).status, 'keep');
  assert.match(git(work, 'branch', '--list', 'autoresearch/frontier/*'), /run-1\n.*run-2/);
  write(work, 'workload.txt', 'a\nb\nc\nd\n');
  assert.equal((await call('experiment', { description: 'same coverage, smaller input' })).status, 'keep');
  assert.doesNotMatch(git(work, 'branch', '--list', 'autoresearch/frontier/*'), /run-2/);
  const live = await control('export');
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(live.text)?.[0];
  assert.ok(url, live.text);
  assert.match(await (await fetch(url)).text(), /machine/);
  const view = await (await fetch(`${url}/view.json`)).json();
  assert.equal(view.objectives.strategy, 'pareto');
  assert.equal((await fetch(`${url}/workload.txt`)).status, 404);
  assert.match((await control('config', { objectiveWeights: { lines: 2 } })).text, /"lines": 2/);
  assert.match((await control('checkpoint after-pareto')).text, /Saved after-pareto \(3 logged runs\)/);
  assert.equal((await control('checkpoint after-pareto')).isError, true, 'checkpoints cannot be overwritten');
  assert.equal((await control('checkpoint ../outside')).isError, true);
  await control('config', { selectionStrategy: 'geomean', objectiveWeights: { lines: 1 } });
  await call('experiment_set', { ignore_runs: [{ run: 1, reason: 'invalid run' }] });
  const head = git(work, 'rev-parse', 'HEAD');
  assert.equal((await control('restore after-pareto')).mode, 'paused');
  assert.equal(git(work, 'rev-parse', 'HEAD'), head, 'restoring history leaves code unchanged');
  assert.equal(readLog(work).some((entry) => entry.type === 'ignore'), false);
  assert.match((await control('config')).text, /"lines": 2/);
  assert.match((await control('checkpoints')).text, /before-restore-/);
});

test('Codex Interrupt cancels a live tool, checkpoints pause, and never logs it', { timeout: 12_000 }, async (t) => {
  const work = setup(t);
  const { call, control } = await connect(t, 'codex', work);
  await call('experiment_set', { metric_name: 'lines' });
  hook('codex', work, 'UserPromptSubmit');
  write(work, '.auto/measure.sh', '#!/bin/bash\ntouch .auto/started\nsleep 60\n', 0o700);
  const promise = call('experiment', { description: 'interrupt fixture', timeout_seconds: 4 });
  for (let i = 0; i < 60 && !fs.existsSync(path.join(work, '.auto/started')); i++) await delay(30);
  assert.ok(fs.existsSync(path.join(work, '.auto/started')));
  assert.match((await call('experiment', { description: 'parallel writer' })).text, /worktree is busy/);
  assert.deepEqual(hook('codex', work, 'Interrupt'), {});
  assert.equal((await promise).isError, true);
  assert.match((await control('status')).text, /paused ·/);
  assert.deepEqual(runs(work), []);
});