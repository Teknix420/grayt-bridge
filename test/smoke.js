// End-to-end smoke test: starts the MCP server over stdio and drives a real (tiny) agent task.
// Usage: node test/smoke.js [--offline]
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const offline = process.argv.includes('--offline');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-test-'));
const work = path.join(home, 'work');
fs.mkdirSync(work);
const outside = path.join(home, 'outside');
fs.mkdirSync(outside);
fs.mkdirSync(path.join(home, 'state'));
fs.writeFileSync(
  path.join(home, 'state', 'config.json'),
  JSON.stringify({ allowed_folders: [{ path: work }], max_parallel: 2, default_effort: 'low' })
);

// Offline: a stand-in agent and a made-up usage log, so the result doesn't depend on this PC.
const offlineEnv = {};
if (offline) {
  const now = new Date().toISOString();
  const day = path.join(home, 'codex', 'sessions', ...now.slice(0, 10).split('-'));
  fs.mkdirSync(day, { recursive: true });
  const rl = { primary: { used_percent: 10, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86400 } };
  fs.writeFileSync(path.join(day, 's.jsonl'), JSON.stringify({ timestamp: now, payload: { rate_limits: rl } }) + '\n');
  offlineEnv.CODEX_HOME = path.join(home, 'codex');
  offlineEnv.GRAYT_BRIDGE_AGENT_JS = path.join(__dirname, 'fake-agent.js');
}

const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
  env: { ...process.env, ...offlineEnv, GRAYT_BRIDGE_HOME: path.join(home, 'state') },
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
function ok(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok - ${msg}`);
}

(async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  ok(init.result.serverInfo.name === 'grayt-bridge', 'initialize');
  const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
  ok(tools.includes('bridge_assign') && tools.includes('memory_write'), `tools/list (${tools.length} tools)`);

  // Memory round trip.
  await call('memory_write', { scope: 'project', project: work, key: 'conventions', content: 'Use 2-space indents.' });
  const mem = await call('memory_read', { scope: 'project', project: work });
  ok(mem.notes.some((n) => n.key === 'conventions'), 'memory write/read');

  // Validation errors.
  const bad = await rpc('tools/call', { name: 'bridge_assign', arguments: { prompt: 'x', cwd: 'relative/path' } });
  ok(bad.result.isError, 'rejects relative cwd');
  const notAllowed = await rpc('tools/call', { name: 'bridge_assign', arguments: { prompt: 'x', cwd: outside } });
  ok(notAllowed.result.isError && /not approved/.test(notAllowed.result.content[0].text), 'rejects folder outside allowlist');
  const full = await rpc('tools/call', { name: 'bridge_assign', arguments: { prompt: 'x', cwd: work, sandbox: 'danger-full-access' } });
  ok(full.result.isError, 'rejects full access unless allowed');

  // Usage floor: with an impossible floor every new task must be refused.
  const cfgFile = path.join(home, "state", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, usage_floor_percent: 101 }));
  const floor = await rpc("tools/call", { name: "bridge_assign", arguments: { prompt: "x", cwd: work } });
  ok(floor.result.isError && /floor/.test(floor.result.content[0].text), "refuses new tasks under the usage floor");
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));

  if (offline) return finish();

  const a = await call('bridge_assign', {
    cwd: work,
    title: 'smoke',
    effort: 'low',
    prompt: 'Create a file named hello.txt containing exactly the text: hello from the agent',
    wait_seconds: 300,
  });
  ok(a.task.status === 'succeeded', `agent task finished (${a.task.status}, ${a.task.seconds}s)`);
  const content = fs.readFileSync(path.join(work, 'hello.txt'), 'utf8').trim();
  ok(content === 'hello from the agent', 'The agent wrote hello.txt');
  const r = await call('bridge_result', { task_id: a.task.id });
  ok(r.final_report.length > 0, 'final report captured');
  ok(a.task.review === 'pending', 'review pending after success');
  const noTest = await rpc('tools/call', { name: 'bridge_review', arguments: { task_id: a.task.id, verdict: 'approved' } });
  ok(noTest.result.isError, 'approval requires a test note');
  const rv = await call('bridge_review', { task_id: a.task.id, verdict: 'approved', tested: 'read hello.txt' });
  ok(rv.task.review === 'approved', 'review recorded');
  const log = await call('memory_read', { scope: 'project', project: work, key: 'task-log' });
  ok(log.notes.length === 1 && log.notes[0].content.includes(a.task.id), 'task outcome saved to project memory');
  const u = await call('bridge_usage', {});
  ok(u.tasks >= 1, `usage summary (${u.total_tokens} tokens)`);
  finish();
})().catch((e) => {
  console.error(e.message);
  srv.kill();
  process.exit(1);
});

function finish() {
  srv.stdin.end();
  console.log(`state kept at ${home}`);
}
