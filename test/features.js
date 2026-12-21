// Tests the development helpers against a fake agent (no agent usage spent):
// check command + automatic retry, stall handling, estimates + approval gate,
// split -> merge (with a conflict), second opinion, PR guard rails, dashboard.
// Usage: node test/features.js
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-f-'));
const repo = path.join(home, 'repo');
const state = path.join(home, 'state');
fs.mkdirSync(repo);
fs.mkdirSync(state);
fs.writeFileSync(
  path.join(state, 'config.json'),
  JSON.stringify({
    allowed_folders: [{ path: repo }],
    max_parallel: 3,
    default_effort: 'low',
    stall_minutes: 0.1, // 6 s, so the stall test is quick
    approval_gate: { efforts: ['xhigh'], max_minutes: 45, max_usage_percent: 10 },
  })
);
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
g('init', '-b', 'main');
g('config', 'user.email', 'test@example.invalid');
g('config', 'user.name', 'test');
fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
// Passes only once fixed.txt exists.
fs.writeFileSync(path.join(repo, 'check.js'), "process.exit(require('fs').existsSync('fixed.txt') ? 0 : (console.log('fixed.txt missing'), 1));\n");
g('add', '.');
g('commit', '-m', 'init');

const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
  env: { ...process.env, GRAYT_BRIDGE_HOME: state, GRAYT_BRIDGE_AGENT_JS: path.join(__dirname, 'fake-agent.js') },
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
function ok(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok - ${msg}`);
}
const done = async (id) => (await call('bridge_wait', { task_id: id, timeout_seconds: 120 })).task;

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'features', version: '0' } });
  const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
  for (const n of ['bridge_split', 'bridge_merge', 'bridge_second_opinion', 'bridge_pr', 'bridge_estimate', 'bridge_dashboard']) ok(tools.includes(n), `tool ${n} listed`);

  // 1. Check command fails, the agent gets one automatic fix-up turn, check passes.
  let a = await call('bridge_assign', { cwd: repo, prompt: 'WRITE:a.txt=one\nONFIX:fixed.txt=ok', check_command: 'node check.js', isolation: 'worktree' });
  let t = await done(a.task.id);
  let r = await call('bridge_result', { task_id: t.id });
  ok(t.status === 'succeeded' && r.check.passed === true && r.check.attempts === 2, 'check failed, auto-retry fixed it, check passed');
  ok(r.usage.input_tokens === 2000, 'usage summed across the retry');
  ok(/check\.js/.test(fs.readFileSync(path.join(state, 'tasks', t.id, 'prompt.md'), 'utf8')), 'brief tells the agent about the check command');
  ok(r.first_attempt_report && !r.CHECK_FAILED, 'first attempt report kept');
  ok(g('show', '--name-only', '--format=', `bridge/${t.id}`).includes('fixed.txt'), 'retry fix committed to the task branch');

  // 2. Check keeps failing: task flagged, not hidden.
  a = await call('bridge_assign', { cwd: repo, prompt: 'WRITE:b.txt=two', check_command: 'node check.js', isolation: 'worktree' });
  t = await done(a.task.id);
  r = await call('bridge_result', { task_id: t.id });
  ok(r.CHECK_FAILED && r.check.attempts === 2 && /fixed.txt missing/.test(r.check.output_tail), 'persistent check failure flagged with output');
  ok(/check command still fails/.test((await call('bridge_wait', { task_id: t.id })).note), 'hint warns about failed check');

  // 3. Stall: a silent agent is stopped.
  a = await call('bridge_assign', { cwd: repo, prompt: 'SLEEP:30', check: false, isolation: 'worktree' });
  t = await done(a.task.id);
  ok(t.status === 'failed' && /printed nothing/.test(t.error), `stalled task stopped (${t.error})`);

  // 4. Estimates and approval gate.
  const est = await call('bridge_estimate', { effort: 'low' });
  ok(est.per_task.minutes >= 0 && est.needs_user_approval === false, `estimate low: ${est.per_task.minutes} min, ${est.per_task.basis}`);
  ok((await call('bridge_estimate', { effort: 'xhigh' })).needs_user_approval === true, 'estimate says xhigh needs approval');
  const gateMsg = await callErr('bridge_assign', { cwd: repo, prompt: 'x', effort: 'xhigh' });
  ok(/needs the user's OK/.test(gateMsg), 'xhigh refused without user_approved');
  a = await call('bridge_assign', { cwd: repo, prompt: 'WRITE:x.txt=1', effort: 'xhigh', user_approved: true, isolation: 'worktree', check: false });
  ok((await done(a.task.id)).status === 'succeeded', 'xhigh runs with user_approved');

  // 5. Split -> review -> merge, with one conflicting part.
  const s = await call('bridge_split', {
    cwd: repo,
    title: 'three parts',
    shared_context: 'Shared background.',
    check_command: 'node -e "process.exit(0)"',
    subtasks: [
      { title: 'part one', prompt: 'WRITE:p1.txt=one\nWRITE:shared.txt=from one' },
      { title: 'part two', prompt: 'WRITE:p2.txt=two' },
      { title: 'part three', prompt: 'WRITE:shared.txt=from three' },
    ],
  });
  ok(s.group && s.tasks.length === 3 && new Set(s.tasks.map((x) => x.branch)).size === 3, 'split made 3 worktree tasks');
  const p1 = fs.readFileSync(path.join(state, 'tasks', s.tasks[0].id, 'prompt.md'), 'utf8');
  ok(/part 1 of 3/.test(p1) && /Shared background/.test(p1), 'subtask brief has group note and shared context');
  for (const x of s.tasks) ok((await done(x.id)).status === 'succeeded', `subtask ${x.title} done`);
  ok(/Still running|not been merged/.test(await callErr('bridge_pr', { group: s.group, user_approved: true })), 'PR refused before merge');
  for (const x of s.tasks) await call('bridge_review', { task_id: x.id, verdict: 'approved', tested: 'fake' });
  const m = await call('bridge_merge', { group: s.group });
  ok(m.merged.length === 2 && m.conflicts.length === 1 && m.conflicts[0].files.includes('shared.txt'), 'merge: 2 merged, 1 conflict on shared.txt');
  ok(m.check && m.check.passed, 'check ran on merged result');
  ok(g('show', `${m.branch}:p1.txt`) === 'one' && g('show', `${m.branch}:p2.txt`) === 'two', 'integration branch has both parts');
  ok(g('status', '--porcelain') === '', 'user checkout untouched');
  ok(/already exists/.test(await callErr('bridge_merge', { group: s.group })), 'second merge refused while branch exists');

  // 6. PR guard rails (never pushes in tests: there is no remote).
  ok(/no remote "origin"/.test(await callErr('bridge_pr', { group: s.group })), 'PR refused without a remote');
  g('remote', 'add', 'origin', path.join(home, 'nowhere.git'));
  ok(/Ask the user first/.test(await callErr('bridge_pr', { group: s.group })), 'PR refused without user_approved');
  ok(/approved \(bridge_review\)|Current review/.test(await callErr('bridge_pr', { task_id: a.task.id, user_approved: true })), 'PR refused for unreviewed task');

  // 7. Second opinion on uncommitted changes.
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base changed by claude\n');
  const so = await call('bridge_second_opinion', { cwd: repo, focus: 'the base change' });
  t = await done(so.task.id);
  const sp = fs.readFileSync(path.join(state, 'tasks', t.id, 'prompt.md'), 'utf8');
  ok(t.status === 'succeeded' && t.sandbox === 'read-only' && /base changed by claude/.test(sp), 'second opinion: read-only task with the diff');
  g('checkout', '--', 'base.txt');
  ok(/No changes/.test(await callErr('bridge_second_opinion', { cwd: repo })), 'second opinion refused with nothing to review');

  // 8. Cleanup of the whole group.
  const c = await call('bridge_cleanup', { group: s.group, delete_branch: true });
  ok(c.tasks.length === 3 && /removed/.test(c.merge_worktree), 'group cleanup removed task and merge worktrees');
  ok(!g('branch', '--list', 'bridge/merge-*'), 'merge branch deleted');

  // 9. Dashboard.
  const d = await call('bridge_dashboard', {});
  const html = fs.readFileSync(d.file, 'utf8');
  ok(html.includes(s.tasks[0].id) && html.includes('printed nothing'), 'dashboard lists tasks and errors');

  console.log('all feature tests passed');
  srv.stdin.end();
})().catch((e) => {
  console.error(e.message);
  console.error(`state kept at ${home}`);
  srv.kill();
  process.exit(1);
});
