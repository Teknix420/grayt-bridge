// Tests the config.json settings max_effort, default_sandbox, default_isolation,
// stale_usage_minutes and keep_task_days against a fake agent (no agent usage spent).
// Usage: node test/settings.js
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-s-'));
const repo = path.join(home, 'repo');
const plain = path.join(home, 'plain'); // not a git repo
const state = path.join(home, 'state');
const codexHome = path.join(home, 'codex');
for (const d of [repo, plain, state, codexHome]) fs.mkdirSync(d);
process.env.GRAYT_BRIDGE_HOME = state;
process.env.CODEX_HOME = codexHome;
const S = require('../server/store');
const L = require('../server/limits');

const cfgFile = path.join(state, 'config.json');
const baseCfg = { allowed_folders: [{ path: repo }, { path: plain }], follow_claude_project: false, default_effort: 'low' };
const setCfg = (extra) => fs.writeFileSync(cfgFile, JSON.stringify({ ...baseCfg, ...extra }));
setCfg({});

const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
g('init', '-b', 'main');
g('config', 'user.email', 'test@example.invalid');
g('config', 'user.name', 'test');
fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
g('add', '.');
g('commit', '-m', 'init');

function ok(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok - ${msg}`);
}

// keep_task_days: old finished records written before the server starts, which prunes at startup.
const old = '2020-01-01T00:00:00.000Z';
const wt = (name) => {
  const p = path.join(state, 'worktrees', name);
  g('worktree', 'add', '-b', `bridge/${name}`, p, 'HEAD');
  return p;
};
const cleanWt = wt('old-clean');
const dirtyWt = wt('old-dirty');
fs.writeFileSync(path.join(dirtyWt, 'unsaved.txt'), 'x');
S.writeTask({ id: 'old-plain', status: 'succeeded', cwd: repo, created_at: old, finished_at: old });
S.writeTask({ id: 'old-clean', status: 'failed', cwd: cleanWt, worktree: cleanWt, repo, branch: 'bridge/old-clean', created_at: old, finished_at: old });
S.writeTask({ id: 'old-dirty', status: 'succeeded', cwd: dirtyWt, worktree: dirtyWt, repo, branch: 'bridge/old-dirty', created_at: old, finished_at: old });
S.writeTask({ id: 'old-running', status: 'running', pid: process.pid, cwd: repo, created_at: old });
S.writeTask({ id: 'recent', status: 'succeeded', cwd: repo, created_at: S.now(), finished_at: S.now() });
setCfg({ keep_task_days: 30 });

const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
  env: { ...process.env, GRAYT_BRIDGE_AGENT_JS: path.join(__dirname, 'fake-agent.js') },
  stdio: ['pipe', 'pipe', 'inherit'],
});
let buf = '';
const waiters = new Map();
srv.stdout.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    waiters.get(m.id)?.(m);
  }
});
let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((res) => waiters.set(id, res));
}
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result.content[0].text;
  if (r.result.isError) throw new Error(text);
  return JSON.parse(text);
}
async function callErr(name, args) {
  try {
    await call(name, args);
  } catch (e) {
    return e.message;
  }
  throw new Error(`FAIL: ${name} should have been refused`);
}
const done = async (id) => (await call('bridge_wait', { task_id: id, timeout_seconds: 120 })).task;
const has = (id) => fs.existsSync(path.join(state, 'tasks', id, 'task.json'));

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'settings', version: '0' } });

  // 1. keep_task_days (pruned 2 s after startup).
  await new Promise((r) => setTimeout(r, 3000));
  ok(!has('old-plain') && !has('old-clean'), 'keep_task_days: old finished tasks removed');
  ok(!fs.existsSync(cleanWt) && g('branch', '--list', 'bridge/old-clean'), 'keep_task_days: clean worktree removed, its branch kept');
  ok(has('old-dirty') && fs.existsSync(path.join(dirtyWt, 'unsaved.txt')), 'keep_task_days: task with uncommitted worktree changes kept');
  ok(has('old-running') && has('recent'), 'keep_task_days: running and recent tasks kept');

  // 2. max_effort.
  setCfg({ max_effort: 'medium' });
  let a = await call('bridge_assign', { prompt: 'WRITE:a.txt=1', cwd: repo, effort: 'xhigh' });
  ok(a.task.effort === 'medium' && /Asked for xhigh/.test(a.task.effort_note), 'max_effort lowers xhigh to medium and says so');
  await done(a.task.id);
  const est = await call('bridge_estimate', { prompt: 'x', effort: 'high' });
  ok(est.per_task.effort === 'medium', 'max_effort applies to estimates');
  a = await call('bridge_assign', { prompt: 'x', cwd: repo, template: 'review' });
  ok(a.task.effort === 'medium', 'max_effort caps the built-in high-effort review template');
  await done(a.task.id);
  a = await call('bridge_assign', { prompt: 'x', cwd: repo, effort: 'low' });
  ok(a.task.effort === 'low' && !a.task.effort_note, 'max_effort leaves lower efforts alone');
  await done(a.task.id);

  // 3. default_sandbox.
  setCfg({ default_sandbox: 'read-only' });
  a = await call('bridge_assign', { prompt: 'x', cwd: repo });
  ok(a.task.sandbox === 'read-only', 'default_sandbox read-only applies when none is asked for');
  await done(a.task.id);
  a = await call('bridge_assign', { prompt: 'x', cwd: repo, sandbox: 'workspace-write' });
  ok(a.task.sandbox === 'workspace-write', 'an explicit sandbox overrides default_sandbox');
  await done(a.task.id);
  setCfg({ default_sandbox: 'danger-full-access' });
  ok(/default_sandbox/.test(await callErr('bridge_assign', { prompt: 'x', cwd: repo })), 'default_sandbox refuses full access');

  // 4. default_isolation.
  setCfg({ default_isolation: 'worktree' });
  a = await call('bridge_assign', { prompt: 'WRITE:iso.txt=1', cwd: repo });
  ok(a.task.branch && a.task.worktree, 'default_isolation worktree gives the task its own branch');
  await done(a.task.id);
  ok(!fs.existsSync(path.join(repo, 'iso.txt')), 'default_isolation worktree left the checkout untouched');
  a = await call('bridge_assign', { prompt: 'x', cwd: plain });
  ok(!a.task.worktree, 'default_isolation worktree falls back to none outside a git repo');
  await done(a.task.id);
  a = await call('bridge_assign', { prompt: 'x', cwd: repo, isolation: 'none' });
  ok(!a.task.worktree, 'an explicit isolation overrides default_isolation');
  await done(a.task.id);
  setCfg({ default_isolation: 'sideways' });
  ok(/default_isolation/.test(await callErr('bridge_assign', { prompt: 'x', cwd: repo })), 'bad default_isolation is refused');

  // 5. stale_usage_minutes (in-process against a fake agent session log 4 hours old).
  const day = path.join(codexHome, 'sessions', '2026', '01', '01');
  fs.mkdirSync(day, { recursive: true });
  const at = new Date(Date.now() - 240 * 60000).toISOString();
  const rl = { primary: { used_percent: 50, window_minutes: 300, resets_at: Math.round(Date.now() / 1000) + 3600 } };
  fs.writeFileSync(path.join(day, 's.jsonl'), JSON.stringify({ timestamp: at, payload: { rate_limits: rl } }) + '\n');
  ok(L.guard({}).stale, 'usage older than the default 180 minutes is flagged stale');
  ok(!L.guard({ stale_usage_minutes: 300 }).stale, 'stale_usage_minutes raises the limit');
  ok(!L.guard({ stale_usage_minutes: 0 }).stale, 'stale_usage_minutes 0 turns the warning off');

  console.log('all settings tests passed');
  srv.stdin.end();
})().catch((e) => {
  console.error(e.message);
  console.error(`state kept at ${home}`);
  srv.kill();
  process.exit(1);
});
