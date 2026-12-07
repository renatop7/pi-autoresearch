import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveWorkDir } from '../../extensions/pi-autoresearch/index.ts';

export class WorkspaceBusy extends Error {}

export function workspaceFor(workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) {
    throw new Error('workspace must be the absolute path of the active project.');
  }
  const cwd = fs.realpathSync(workspace);
  const workDir = fs.realpathSync(resolveWorkDir(cwd));
  if (!fs.statSync(cwd).isDirectory() || !fs.statSync(workDir).isDirectory()) {
    throw new Error('workspace and workingDir must be directories.');
  }
  const hash = createHash('sha256').update(workDir).digest('hex');
  // MCP and hook subprocesses may inherit different TMPDIR values (including
  // a sanitized environment). Use the same OS-level lock namespace for both.
  const lockRoot = path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', `autoresearch-ports-${process.getuid?.() ?? 'user'}`);
  return {
    cwd, workDir, lockRoot,
    file: path.join(workDir, '.auto', 'portable-state.json'),
    lock: path.join(lockRoot, hash),
  };
}

export function readCheckpoint({ cwd, file }) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.version !== 1 || !['on', 'paused', 'off'].includes(state.cursor?.loop?.phase)) {
      throw new Error(`Invalid portable checkpoint: ${file}`);
    }
    if (state.cwd !== cwd) throw new Error(`This autoresearch worktree belongs to ${state.cwd}. Use that workspace, or move the worktree to a new session.`);
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function saveCheckpoint({ cwd, file }, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: 1, cwd, ...state }) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// The lock follows the *effective worktree*, across all harness and hook processes.
// We intentionally do not reclaim a lock on a guessed PID timeout: a benchmark or
// Git mutation may still be in flight. A hard kill leaves a visible recovery path.
export async function inWorkspace(ws, { signal, cancelable = false } = {}, run) {
  fs.mkdirSync(ws.lockRoot, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(ws.lockRoot);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error(`Autoresearch requires a private lock directory owned by the current user: ${ws.lockRoot}`);
  }
  try {
    fs.mkdirSync(ws.lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new WorkspaceBusy(`Autoresearch worktree is busy. If its process and children are confirmed gone after a hard kill, remove the stale lock: ${ws.lock}`);
    }
    throw error;
  }
  let timer;
  const cancel = new AbortController();
  const abort = () => cancel.abort();
  try {
    if (signal?.aborted) cancel.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (cancelable) {
      const token = randomUUID();
      fs.writeFileSync(path.join(ws.lock, 'owner.json'), JSON.stringify({ pid: process.pid, token, cwd: ws.cwd }));
      const marker = path.join(ws.lock, `${token}.cancel`);
      timer = setInterval(() => { if (fs.existsSync(marker)) cancel.abort(); }, 50);
      timer.unref();
    }
    return await run(cancel.signal);
  } finally {
    clearInterval(timer);
    signal?.removeEventListener('abort', abort);
    fs.rmSync(ws.lock, { recursive: true, force: true });
  }
}

export function requestCancel(ws) {
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(path.join(ws.lock, 'owner.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (owner.cwd !== ws.cwd || !/^[a-f0-9-]{36}$/.test(owner.token)) return false;
  try {
    fs.closeSync(fs.openSync(path.join(ws.lock, `${owner.token}.cancel`), 'w', 0o600));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function terminate(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* already exited */ }
}

// Implements Pi's exec contract for Git and checks. The benchmark process
// itself (including streaming, timing and process-group abort) is upstream code.
export function exec(program, args, { cwd, timeout = 0, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let killed = false;
    const stdout = [], stderr = [];
    const stop = () => { killed = true; terminate(child); };
    const timer = timeout > 0 ? setTimeout(stop, timeout) : null;
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); };
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code) => {
      cleanup();
      resolve({ code, killed, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}
