// Shared state helpers for the Grayt Bridge MCP server and task runner.
// All state lives on disk so tasks outlive the Claude session that started them.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const HOME = process.env.GRAYT_BRIDGE_HOME || path.join(os.homedir(), '.grayt-bridge');
const TASKS = path.join(HOME, 'tasks');
const LOCK = path.join(HOME, 'slot.lock');

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
const FINAL = ['succeeded', 'failed', 'cancelled'];

function ensureDirs() {
  fs.mkdirSync(TASKS, { recursive: true });
}

function taskDir(id) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(id))) throw new Error(`Bad task id: ${id}`);
  return path.join(TASKS, id);
}

function newId() {
  const d = new Date();
  const stamp = d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // yyyymmddhhmmss
  return `t${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function now() {
  return new Date().toISOString();
}

function readTask(id) {
  const file = path.join(taskDir(id), 'task.json');
  if (!fs.existsSync(file)) return null;
  // A writer may be mid-rename; retry briefly.
  for (let i = 0; i < 5; i++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (i === 4) throw e;
      sleepSync(20);
    }
  }
  return null;
}

function writeTask(task) {
  const dir = taskDir(task.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'task.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(task, null, 2));
  for (let i = 0; i < 10; i++) {
    try {
      fs.renameSync(tmp, file);
      return task;
    } catch (e) {
      // Windows: a reader holding the file open can make rename fail briefly.
      if (i === 9) throw e;
      sleepSync(25);
    }
  }
  return task;
}

function updateTask(id, patch) {
  const t = readTask(id);
  if (!t) throw new Error(`No task ${id}`);
  Object.assign(t, patch, { updated_at: now() });
  return writeTask(t);
}

function listTasks() {
  ensureDirs();
  return fs
    .readdirSync(TASKS)
    .filter((n) => fs.existsSync(path.join(TASKS, n, 'task.json')))
    .map((n) => {
      try {
        return readTask(n);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// A task whose runner died without writing a final state is reported as failed.
function reconcile(task) {
  if (!task || FINAL.includes(task.status)) return task;
  if (task.runner_pid && !isAlive(task.runner_pid)) {
    return updateTask(task.id, {
      status: 'failed',
      error: task.error || 'Runner process exited unexpectedly (PC restart or crash?).',
      finished_at: task.finished_at || now(),
    });
  }
  return task;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Cross-process mutex using an exclusive mkdir. Stale locks (>30s) are broken.
function withLock(fn) {
  ensureDirs();
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      fs.mkdirSync(LOCK);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(LOCK).mtimeMs;
        if (age > 30000) fs.rmSync(LOCK, { recursive: true, force: true });
      } catch {}
      if (Date.now() > deadline) throw new Error('Timed out waiting for slot lock');
      sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(LOCK, { recursive: true, force: true });
    } catch {}
  }
}

function runningCount() {
  return listTasks().map(reconcile).filter((t) => t.status === 'running').length;
}

// User-edited config: <home>/config.json. Claude cannot change it through the tools, so the
// allowlist is the user's one-time grant of which folders the agent may work in.
// Besides that list, the agent may work in the project Claude Code itself has open (see claudeRule),
// unless the user turns that off with "follow_claude_project": false.
const CONFIG_FILE = path.join(HOME, 'config.json');
const CONFIG_EXAMPLE = {
  allowed_folders: [],
  follow_claude_project: true,
  max_parallel: 2,
};

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`Cannot read ${CONFIG_FILE}: ${e.message}`);
  }
  const folders = (cfg.allowed_folders || []).map((f) => (typeof f === 'string' ? { path: f } : f)).filter((f) => f && f.path);
  return { ...cfg, allowed_folders: folders };
}

function norm(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function inside(dir, root) {
  const d = norm(dir);
  const r = norm(root);
  return d === r || d.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

// Folders too broad to approve just because Claude was started there: a drive or filesystem
// root, or the user's home folder itself. Those still work if the user lists them in config.
function tooBroad(dir) {
  const r = path.resolve(dir);
  return path.parse(r).root === r || norm(r) === norm(os.homedir());
}

// The rule for a folder inside the project Claude Code has open right now (its MCP roots, or
// CLAUDE_PROJECT_DIR). Same limits as a default allowed_folders entry: workspace-write at most,
// no network, never full access. Claude already edits that folder itself, so the agent gets no
// reach Claude does not have.
function claudeRule(dir, claudeRoots, cfg) {
  if ((cfg || loadConfig()).follow_claude_project === false) return null;
  let best = null;
  for (const root of claudeRoots || []) {
    if (!root || !path.isAbsolute(root) || tooBroad(root) || !inside(dir, root)) continue;
    if (!best || norm(root).length > norm(best).length) best = root;
  }
  return best ? { path: path.resolve(best), network: false, allow_full_access: false, from_claude_project: true } : null;
}

// Returns the most specific allowed_folders entry containing dir; failing that, the rule for
// Claude's current project if dir is inside it; or null.
function folderRule(dir, claudeRoots) {
  const cfg = loadConfig();
  let best = null;
  for (const f of cfg.allowed_folders) {
    if (inside(dir, f.path) && (!best || norm(f.path).length > norm(best.path).length)) best = f;
  }
  return best || claudeRule(dir, claudeRoots, cfg);
}

function maxParallel() {
  const n = parseInt(process.env.GRAYT_BRIDGE_MAX_PARALLEL || loadConfig().max_parallel || '2', 10);
  return Math.max(1, n || 2);
}

function resolveAgent() {
  const override = process.env.GRAYT_BRIDGE_AGENT_JS;
  if (override && fs.existsSync(override)) return { cmd: process.execPath, pre: [override] };
  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  }
  for (const c of candidates) if (fs.existsSync(c)) return { cmd: process.execPath, pre: [c] };
  // Fall back to whatever `codex` is on PATH.
  return { cmd: process.platform === 'win32' ? 'codex.cmd' : 'codex', pre: [], shell: process.platform === 'win32' };
}

module.exports = {
  CONFIG_FILE,
  CONFIG_EXAMPLE,
  loadConfig,
  folderRule,
  claudeRule,
  tooBroad,
  maxParallel,
  HOME,
  TASKS,
  EFFORTS,
  SANDBOXES,
  FINAL,
  ensureDirs,
  taskDir,
  newId,
  now,
  readTask,
  writeTask,
  updateTask,
  listTasks,
  isAlive,
  reconcile,
  withLock,
  runningCount,
  resolveAgent,
  sleepSync,
};
