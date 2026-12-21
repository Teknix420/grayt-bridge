// Tests worktree isolation, follow-up (session resume), cancel and cleanup against real agent.
// Usage: node test/worktree.js
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-wt-'));
const repo = path.join(home, 'repo');
fs.mkdirSync(repo);
fs.mkdirSync(path.join(home, 'state'));
fs.writeFileSync(path.join(home, 'state', 'config.json'), JSON.stringify({ allowed_folders: [repo], default_effort: 'low' }));
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
g('init', '-b', 'main');
g('config', 'user.email', 'test@example.invalid');
g('config', 'user.name', 'test');
fs.writeFileSync(path.join(repo, 'README.md'), '# test\n');
g('add', '.');
g('commit', '-m', 'init');

const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
  env: { ...process.env, GRAYT_BRIDGE_HOME: path.join(home, 'state') },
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
let n = 1;
const rpc = (method, params) => {
  const id = n++;
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((r) => waiters.set(id, r));
};
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args });
  if (r.result.isError) throw new Error(r.result.content[0].text);
  return JSON.parse(r.result.content[0].text);
}
const ok = (c, m) => {
  if (!c) throw new Error(`FAIL: ${m}`);
  console.log(`ok - ${m}`);
};

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });

  const a = await call('bridge_assign', {
    cwd: repo,
    isolation: 'worktree',
    prompt: 'Create notes.txt containing the single line: one.',
    wait_seconds: 300,
  });
  ok(a.task.status === 'succeeded', `worktree task (${a.task.status}, ${a.task.seconds}s)`);
  ok(!fs.existsSync(path.join(repo, 'notes.txt')), 'main checkout untouched');
  ok(fs.existsSync(path.join(a.task.worktree, 'notes.txt')), 'file written in worktree');
  const r = await call('bridge_result', { task_id: a.task.id });
  ok(r.commit && /bridge:/.test(r.git.commits_since_base), `bridge committed to branch (${r.git.commits_since_base})`);

  const f = await call('bridge_followup', { task_id: a.task.id, prompt: 'Append a second line "two" to notes.txt. Do not commit.', wait_seconds: 300 });
  ok(f.task.status === 'succeeded', `follow-up (${f.task.status}, ${f.task.seconds}s)`);
  const notes = fs.readFileSync(path.join(a.task.worktree, 'notes.txt'), 'utf8');
  ok(/one\.?\s+two/.test(notes), 'follow-up continued in same worktree');

  fs.writeFileSync(path.join(a.task.worktree, 'uncommitted.txt'), 'x');
  const blocked = await rpc('tools/call', { name: 'bridge_cleanup', arguments: { task_id: a.task.id } });
  ok(blocked.result.isError, 'cleanup refuses dirty worktree');
  await call('bridge_cleanup', { task_id: a.task.id, force: true, delete_branch: true });
  ok(!fs.existsSync(a.task.worktree), 'worktree removed');

  const c = await call('bridge_assign', { cwd: repo, prompt: 'Run `ping -n 120 127.0.0.1` and report the output.', effort: 'low' });
  await new Promise((res) => setTimeout(res, 8000));
  const cx = await call('bridge_cancel', { task_id: c.task.id });
  ok(cx.task.status === 'cancelled', `cancel (${cx.task.status})`);

  srv.stdin.end();
  console.log(`state kept at ${home}`);
})().catch((e) => {
  console.error(e.message);
  srv.kill();
  process.exit(1);
});
