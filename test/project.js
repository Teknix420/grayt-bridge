// Tests that Grayt Bridge follows the project Claude Code has open (no agent usage spent):
// roots/list at task time, the list_changed refresh, cwd defaulting, the safe defaults for
// that folder, the drive-root/home guard, follow_claude_project: false, CLAUDE_PROJECT_DIR.
// Usage: node test/project.js
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-p-'));
const state = path.join(home, 'state');
const projA = path.join(home, 'projA');
const projB = path.join(home, 'projB');
const outside = path.join(home, 'outside');
for (const d of [state, projA, projB, outside, path.join(projA, 'sub')]) fs.mkdirSync(d, { recursive: true });
const cfgFile = path.join(state, 'config.json');
fs.writeFileSync(cfgFile, JSON.stringify({ allowed_folders: [], default_effort: 'low', review_required: false }));
const toUri = (p) => require('url').pathToFileURL(p).href;

function startServer({ roots, env = {} }) {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: '', GRAYT_BRIDGE_HOME: state, GRAYT_BRIDGE_AGENT_JS: path.join(__dirname, 'fake-agent.js'), ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const s = { srv, roots, rootsAsked: 0, nextId: 1, waiters: new Map() };
  let buf = '';
  srv.stdout.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (m.method === 'roots/list') {
        // Play the part of Claude Code: answer with the current project.
        s.rootsAsked++;
        srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: s.roots.map((r) => ({ uri: toUri(r), name: path.basename(r) })) } }) + '\n');
      } else s.waiters.get(m.id)?.(m);
    }
  });
  s.rpc = (method, params) => {
    const id = s.nextId++;
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res) => s.waiters.set(id, res));
  };
  s.notify = (method) => srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  s.call = async (name, args) => {
    const r = await s.rpc('tools/call', { name, arguments: args });
    return { error: r.result.isError ? r.result.content[0].text : null, data: r.result.isError ? null : JSON.parse(r.result.content[0].text) };
  };
  s.init = (caps) => s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: caps, clientInfo: { name: 'test', version: '0' } });
  return s;
}

function ok(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok - ${msg}`);
}
const taskFile = (id) => JSON.parse(fs.readFileSync(path.join(state, 'tasks', id, 'task.json'), 'utf8'));
const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

(async () => {
  // --- A client with roots: Claude Code. ---
  const s = startServer({ roots: [projA] });
  await s.init({ roots: { listChanged: true } });

  let r = await s.call('bridge_assign', { prompt: 'WRITE:a.txt=from A', title: 'no cwd', wait_seconds: 60 });
  ok(!r.error, `task with no cwd starts (${r.error || 'ok'})`);
  ok(norm(r.data.task.cwd) === norm(projA), 'no cwd -> runs in Claude\'s current project');
  ok(fs.existsSync(path.join(projA, 'a.txt')), 'The agent wrote into that project');
  ok(taskFile(r.data.task.id).network === false, 'no network for the followed project');

  r = await s.call('bridge_assign', { prompt: 'x', cwd: path.join(projA, 'sub'), dry_run: true });
  ok(!r.error, 'a subfolder of the project is approved');
  r = await s.call('bridge_assign', { prompt: 'x', cwd: outside, dry_run: true });
  ok(r.error && /not approved/.test(r.error) && r.error.includes(projA), 'a folder outside the project is refused, and the error names the project');
  r = await s.call('bridge_assign', { prompt: 'x', cwd: projA, sandbox: 'danger-full-access' });
  ok(r.error && /not allowed/.test(r.error), 'full access stays refused for the followed project');

  const asked = s.rootsAsked;
  await s.call('bridge_assign', { prompt: 'x', dry_run: true });
  ok(s.rootsAsked === asked, 'roots answer is cached until it changes');

  // Claude switches project: the agent follows.
  s.roots = [projB];
  s.notify('notifications/roots/list_changed');
  r = await s.call('bridge_assign', { prompt: 'WRITE:b.txt=from B', title: 'after switch', wait_seconds: 60 });
  ok(!r.error && norm(r.data.task.cwd) === norm(projB), 'after Claude switches project, a task with no cwd runs in the new one');
  ok(fs.existsSync(path.join(projB, 'b.txt')), 'The agent wrote into the new project');
  r = await s.call('bridge_assign', { prompt: 'x', cwd: projA, dry_run: true });
  ok(r.error && /not approved/.test(r.error), 'the old project is no longer approved');

  // Memory defaults to the current project too.
  r = await s.call('memory_write', { scope: 'project', key: 'k', content: 'note' });
  ok(!r.error, 'memory_write with no project uses Claude\'s project');
  r = await s.call('memory_read', { scope: 'project', project: projB, key: 'k' });
  ok(r.data.notes.length === 1, 'note stored under that project');

  // Drive root and home folder are never approved by following.
  s.roots = [path.parse(home).root];
  s.notify('notifications/roots/list_changed');
  r = await s.call('bridge_assign', { prompt: 'x', cwd: projA, dry_run: true });
  ok(r.error && /not approved/.test(r.error), 'Claude opened at a drive root does not approve the whole drive');

  // The user's own entry wins (here: network on).
  s.roots = [projA];
  s.notify('notifications/roots/list_changed');
  fs.writeFileSync(cfgFile, JSON.stringify({ allowed_folders: [{ path: projA, network: true }], review_required: false }));
  r = await s.call('bridge_assign', { prompt: 'x', dry_run: true });
  ok(!r.error && taskFile(r.data.task.id).network === true, 'a user-approved entry overrides the defaults');

  // Turned off: only allowed_folders count.
  fs.writeFileSync(cfgFile, JSON.stringify({ allowed_folders: [], follow_claude_project: false, review_required: false }));
  r = await s.call('bridge_assign', { prompt: 'x', cwd: projA, dry_run: true });
  ok(r.error && /turned off/.test(r.error), 'follow_claude_project: false refuses the current project');
  fs.writeFileSync(cfgFile, JSON.stringify({ allowed_folders: [], review_required: false }));

  const st = await s.call('bridge_selftest', {});
  const line = st.data.checks.find((c) => c.name === "Claude's current project");
  ok(line && line.ok && line.detail.includes(projA), 'self-test shows Claude\'s current project');
  s.srv.stdin.end();

  // --- A client without roots: CLAUDE_PROJECT_DIR fallback. ---
  const e = startServer({ roots: [], env: { CLAUDE_PROJECT_DIR: projB } });
  await e.init({});
  r = await e.call('bridge_assign', { prompt: 'x', dry_run: true });
  ok(!r.error && norm(r.data.task.cwd) === norm(projB), 'without roots, CLAUDE_PROJECT_DIR is used');
  ok(e.rootsAsked === 0, 'roots/list is not sent to a client that did not offer it');
  e.srv.stdin.end();

  // --- No project known at all. ---
  const n = startServer({ roots: [] });
  await n.init({});
  r = await n.call('bridge_assign', { prompt: 'x', dry_run: true });
  ok(r.error && /cwd was not given/.test(r.error), 'no cwd and no project: clear error');
  n.srv.stdin.end();
  console.log('all project-following tests passed');
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
