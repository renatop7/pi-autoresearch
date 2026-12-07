import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(root, 'dist');
const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const bundlePath = 'extensions/pi-autoresearch/host.mjs';
const description = 'Autonomous benchmark experiments with correctness checks, Git keep/discard, and Pareto optimization.';
const distPath = (pkg, file) => path.join(path.dirname(fileURLToPath(import.meta.resolve(pkg))), file);

// The extension only uses these utilities, not Pi's provider clients, shell
// adapters, telemetries, or interactive entry point. Bundle the exact upstream
// implementations from their defining modules, not a separate reimplementation.
const imports = {
  '@earendil-works/pi-coding-agent': {
    'truncateTail, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize': 'core/tools/truncate.js',
  },
  '@earendil-works/pi-ai': { StringEnum: 'utils/string-enum.js' },
  '@earendil-works/pi-tui': {
    Text: 'components/text.js',
    matchesKey: 'keys.js',
    'truncateToWidth, visibleWidth, wrapTextWithAnsi': 'utils.js',
  },
};

const bundled = await build({
  entryPoints: [path.join(root, 'ports/src/main.mjs')],
  outfile: bundlePath,
  absWorkingDir: root,
  platform: 'node', target: 'node22', format: 'esm', bundle: true,
  write: false, metafile: true, legalComments: 'inline',
  banner: { js: 'import { createRequire as __arCreateRequire } from "node:module";\nconst require = __arCreateRequire(import.meta.url);' },
  define: { __AUTORESEARCH_VERSION__: JSON.stringify(version) },
  plugins: [{
    name: 'pi-utility-entrypoints',
    setup(builder) {
      builder.onResolve({ filter: /^@earendil-works\/pi-(coding-agent|ai|tui)$/ }, ({ path: name }) => ({ path: name, namespace: 'pi-utilities' }));
      builder.onLoad({ filter: /.*/, namespace: 'pi-utilities' }, ({ path: name }) => ({
        resolveDir: root,
        contents: [
          ...Object.entries(imports[name]).map(([exports, file]) => `export { ${exports} } from ${JSON.stringify(distPath(name, file))};`),
          // Pi shortcut lookup is explicitly disabled in the adapter.
          name === '@earendil-works/pi-coding-agent' ? 'export function getAgentDir() { throw new Error("Pi shortcuts are unavailable in portable hosts"); }' : '',
        ].join('\n'),
      }));
    },
  }],
});

async function licenses() {
  const packages = new Map();
  // Include only npm packages that contribute bytes to this specific artifact.
  for (const [file, info] of Object.entries(bundled.metafile.outputs[bundlePath].inputs)) {
    if (!info.bytesInOutput || !file.includes('node_modules/')) continue;
    const relative = file.split('node_modules/').at(-1);
    const depth = relative.startsWith('@') ? 2 : 1;
    const pkgRoot = path.resolve(root, file.slice(0, -relative.length) + relative.split('/').slice(0, depth).join('/'));
    const manifest = JSON.parse(await fs.readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
    const key = `${manifest.name}@${manifest.version}`;
    if (packages.has(key)) continue;
    const names = (await fs.readdir(pkgRoot)).filter((name) => /^(licen[sc]e|copyright|notice|copying)(\.|$)/i.test(name));
    if (!names.length && Object.hasOwn(imports, manifest.name) && manifest.license === 'MIT') {
      // These Pi npm tarballs omit the repository's root license.
      packages.set(key, `## ${key}\n\nhttps://github.com/earendil-works/pi/blob/v1.7.0/LICENSE\n\n${await fs.readFile(path.join(root, 'ports/licenses/pi-MIT.txt'), 'utf8')}`);
    } else {
      if (!names.length) throw new Error(`No license or notice file found in ${key}`);
      packages.set(key, `## ${key}\n\n` + (await Promise.all(names.sort().map(async (name) => `${name}\n\n${await fs.readFile(path.join(pkgRoot, name), 'utf8')}`))).join('\n\n'));
    }
  }
  return '# Bundled dependency licenses\n\n' + [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([, contents]) => contents).join('\n\n');
}

const claudeEvents = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'PostToolUseFailure', 'PostCompact'];
const codexEvents = ['SessionStart', 'UserPromptSubmit', 'Stop', 'Interrupt', 'PostCompact'];
function terminalHooks(host, events, variable) {
  return { hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{
    type: 'command', command: `node "\${${variable}}/${bundlePath}" hook ${host}`,
    timeout: event === 'Interrupt' ? 3 : 10,
  }] }]])) };
}

async function json(directory, file, value) {
  const dest = path.join(directory, file);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, JSON.stringify(value, null, 2) + '\n');
}

function mcpConfig(variable, timeouts) {
  return { mcpServers: { autoresearch: {
    command: 'node', args: [`\${${variable}}/${bundlePath}`, 'mcp'], ...timeouts,
  } } };
}

function portableSkill(content, name) {
  if (name === 'autoresearch-create') {
    return content
      .replace('Pi-native autonomous experiment loop', 'Autonomous experiment loop')
      .replace('into Pi\'s session tree, auto-excludes `.auto/` via `.git/info/exclude`, and writes a gitignored `.auto/log.jsonl` mirror', 'in gitignored `.auto/log.jsonl` and auto-excludes `.auto/` via `.git/info/exclude`')
      .replace('into Pi\'s session tree (+ gitignored `.auto/log.jsonl` mirror)', 'into gitignored `.auto/log.jsonl`')
      .replace('Fullscreen dashboard: `/autoresearch dashboard`.', 'Use the `autoresearch` MCP tool with `action: "dashboard"` or `"export"`.')
      .replace('## Pi-Native Log & Session Files\n\nThe **Pi session tree** (`autoresearch-config` / `autoresearch-run` custom entries) is the primary source of truth. Forking or rewinding in Pi (`/tree`, `/fork`) forks/rewinds your experiment history natively, and Pi compaction never deletes custom entries.', '## Worktree Log & Session Files\n\nAll MCP tools require `workspace`: the absolute path of the active project before any `workingDir` override. Use one conversation per dedicated Git worktree. The gitignored `.auto/log.jsonl` is the primary source of truth across restarts, host compactions, and Git branch switches; native conversation forks do not fork history. Use named checkpoints for explicit log/settings snapshots and restore.')
      .replace('Gitignored read-only mirror of Pi\'s session log', 'Gitignored tool-managed experiment log')
      .replace('Everything lives durably in Pi\'s session tree;', 'Everything lives durably in the tool-managed log;')
      .replace('- **Resume via Pi (`pi -c` / `/resume`)** to keep full Pi session-tree history; use Pi `/tree` to fork or rewind search branches cleanly.', '- **Resume with the bundled autoresearch skill** using `resume`; history comes from the worktree. Use `summary` to rehydrate after compaction.')
      .replace('**NEVER STOP unless interrupted or native recovery is exhausted.** Respect Esc/user abort: the extension persistently pauses and requires explicit `/autoresearch resume` or `/autoresearch <context>`.', '**Keep going until interrupted, a configured safety/iteration limit is reached, or native recovery is exhausted.** On cancellation, do not retry. Use `resume` after a pause. If the host did not signal an interrupt, run `pause` explicitly.');
  }
  if (name === 'autoresearch-finalize') {
    return content.replace('context: fork\n', '').replace('## Step 1 — Analyze and Propose Groups',
      'First call the `autoresearch` MCP tool with the absolute project `workspace` and `action: "finalize"` if the loop has not already been stopped. Run the analysis and the bundled script in the effective `workingDir`.\n\n## Step 1 — Analyze and Propose Groups');
  }
  return content.replaceAll('into Pi\'s session tree', 'into the worktree experiment log')
    .replaceAll('Pi session tree', 'worktree experiment log')
    .replaceAll('Pi-native', 'tool-managed')
    .replace('Durable run history lives in Pi\'s session tree (`autoresearch-config` / `autoresearch-run` entries) with a gitignored `.auto/log.jsonl` mirror.', 'Durable run history lives in the gitignored `.auto/log.jsonl`.');
}

const bundledLicenses = await licenses();
const outputs = ['claude-code', 'codex', 'antigravity'];
for (const name of outputs) {
  const dir = path.join(dist, name);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(path.dirname(path.join(dir, bundlePath)), { recursive: true });
  await fs.writeFile(path.join(dir, bundlePath), bundled.outputFiles[0].contents);
  await fs.cp(path.join(root, 'skills'), path.join(dir, 'skills'), { recursive: true });
  for (const entry of await fs.readdir(path.join(dir, 'skills'))) {
    const file = path.join(dir, 'skills', entry, 'SKILL.md');
    await fs.writeFile(file, portableSkill(await fs.readFile(file, 'utf8'), entry));
  }
  await fs.cp(path.join(root, 'ports/skills'), path.join(dir, 'skills'), { recursive: true });
  await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
  await fs.copyFile(path.join(root, 'assets/template.html'), path.join(dir, 'assets/template.html'));
  await fs.copyFile(path.join(root, 'assets/logo.webp'), path.join(dir, 'assets/logo.webp'));
  await fs.copyFile(path.join(root, 'LICENSE'), path.join(dir, 'LICENSE'));
  await fs.copyFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), path.join(dir, 'THIRD_PARTY_NOTICES.md'));
  await fs.copyFile(path.join(root, 'ports/README.md'), path.join(dir, 'README.md'));
  await fs.writeFile(path.join(dir, 'BUNDLED_LICENSES.md'), bundledLicenses);
  const manifest = { name: 'autoresearch', version, description };
  if (name === 'claude-code') {
    await json(dir, '.claude-plugin/plugin.json', { ...manifest, author: { name: 'David Cortés and contributors' } });
    await json(dir, '.mcp.json', mcpConfig('CLAUDE_PLUGIN_ROOT', { timeout: 1_200_000 }));
    await json(dir, 'hooks/hooks.json', terminalHooks('claude', claudeEvents, 'CLAUDE_PLUGIN_ROOT'));
  } else if (name === 'codex') {
    await json(dir, '.codex-plugin/plugin.json', { ...manifest, skills: './skills/', interface: { displayName: 'Autoresearch', shortDescription: 'Run autonomous benchmark experiments' } });
    // Codex's .mcp.json compatibility loader anchors a relative cwd to the
    // installed plugin directory; it does not expand PLUGIN_ROOT in argv.
    await json(dir, '.mcp.json', { mcpServers: { autoresearch: {
      command: 'node', args: [`./${bundlePath}`, 'mcp'], cwd: '.', tool_timeout_sec: 1200,
    } } });
    await json(dir, 'hooks/hooks.json', terminalHooks('codex', codexEvents, 'PLUGIN_ROOT'));
  } else {
    await json(dir, 'plugin.json', { $schema: 'https://antigravity.google/schemas/v1/plugin.json', ...manifest, displayName: 'Autoresearch', license: 'MIT', logo: 'assets/logo.webp' });
    await json(dir, 'mcp_config.json', mcpConfig('PLUGIN_ROOT', { timeoutSeconds: 1200 }));
    await fs.mkdir(path.join(dir, 'scripts'));
    await fs.writeFile(path.join(dir, 'scripts/lifecycle.sh'), `#!/usr/bin/env bash\nset -euo pipefail\nexec node "$(dirname -- "$0")/../${bundlePath}" hook antigravity\n`, { mode: 0o755 });
    const handler = { type: 'command', command: './scripts/lifecycle.sh', timeout: 10 };
    await json(dir, 'hooks.json', { autoresearch: { SessionStart: [handler], Stop: [handler] } });
  }
}

await json(dist, '.agents/plugins/marketplace.json', {
  name: 'autoresearch-local',
  plugins: [{ name: 'autoresearch', source: { source: 'local', path: './codex' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }],
});
console.log(`Built ${outputs.map((name) => `dist/${name}`).join(', ')}`);
