// Small MCP client for the tests: starts the server and calls its tools.
'use strict';

const { spawn } = require('child_process');
const path = require('path');

module.exports = function start(env) {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiters = new Map();
  let buf = '';
  let nextId = 1;
  srv.stdout.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      waiters.get(m.id)?.(m);
    }
  });
  async function call(name, args = {}) {
    const id = nextId++;
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const r = await new Promise((res) => waiters.set(id, res));
    const text = r.result.content[0].text;
    if (r.result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  async function callErr(name, args) {
    let out;
    try {
      out = await call(name, args);
    } catch (e) {
      return e.message;
    }
    throw new Error(`FAIL: ${name} should have been refused, got ${JSON.stringify(out).slice(0, 300)}`);
  }
  async function run(name, args) {
    const a = await call(name, args);
    const t = (await call('bridge_wait', { task_id: a.task.id, timeout_seconds: 120 })).task;
    return { t, r: await call('bridge_result', { task_id: t.id }) };
  }
  return { srv, call, callErr, run, stop: () => srv.stdin.end() };
};
