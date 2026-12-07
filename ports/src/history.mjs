import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { reconstructJsonlState } from '../../extensions/pi-autoresearch/jsonl.ts';
import { sessionFilePath } from '../../extensions/pi-autoresearch/paths.ts';

function directory(ws) {
  return path.join(ws.workDir, '.auto', 'checkpoints');
}

function checkpointPath(ws, name) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(name)) {
    throw new Error('Checkpoint name must be 1–80 letters, digits, hyphens, or underscores, starting with a letter or digit.');
  }
  return path.join(directory(ws), `${name}.json`);
}

function replaceFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function saveHistory(ws, name) {
  const target = checkpointPath(ws, name);
  const logPath = sessionFilePath(ws.workDir, 'log');
  const configPath = sessionFilePath(ws.cwd, 'config');
  if (!fs.existsSync(logPath)) throw new Error('No experiment log to checkpoint.');
  const log = fs.readFileSync(logPath, 'utf8');
  const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
  const runs = reconstructJsonlState(log).results;
  const entry = { version: 1, when: new Date().toISOString(), cwd: ws.cwd, workDir: ws.workDir, runCount: runs.length, log, config };
  fs.mkdirSync(directory(ws), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(entry) + '\n', { flag: 'wx', mode: 0o600 });
  return `${name} (${entry.runCount} logged runs)`;
}

export function listHistory(ws) {
  if (!fs.existsSync(directory(ws))) return [];
  return fs.readdirSync(directory(ws)).filter((name) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.json$/.test(name))
    .map((name) => name.slice(0, -5)).sort();
}

// Preserve the currently visible history before replacing anything. Like Pi
// conversation rewind, this changes experiment history, not the Git checkout.
export function restoreHistory(ws, name) {
  const entry = JSON.parse(fs.readFileSync(checkpointPath(ws, name), 'utf8'));
  if (entry.version !== 1 || entry.cwd !== ws.cwd || entry.workDir !== ws.workDir || typeof entry.log !== 'string' ||
    (entry.config !== null && typeof entry.config !== 'string')) {
    throw new Error('Invalid checkpoint, or it belongs to a different worktree/configuration root.');
  }
  const config = entry.config === null ? {} : JSON.parse(entry.config);
  const redirected = fs.realpathSync(path.resolve(ws.cwd, config.workingDir ?? '.'));
  if (redirected !== ws.workDir) throw new Error('Checkpoint would change workingDir. Use the original project directory.');
  const log = sessionFilePath(ws.workDir, 'log');
  const settings = sessionFilePath(ws.cwd, 'config');
  // A cleared session can still have settings. The restore must never
  // overwrite them without first leaving a recoverable file.
  let backup = null;
  if (fs.existsSync(log)) backup = saveHistory(ws, `before-restore-${randomUUID()}`);
  else if (fs.existsSync(settings)) {
    backup = `settings-${randomUUID()}.json`;
    replaceFile(path.join(directory(ws), backup + '.bak'), fs.readFileSync(settings));
    backup += '.bak';
  }
  if (entry.config !== null) replaceFile(settings, entry.config);
  else fs.rmSync(settings, { force: true });
  replaceFile(log, entry.log);
  return { backup, count: reconstructJsonlState(entry.log).results.length };
}
