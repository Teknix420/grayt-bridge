// Runs the REAL OpenCode program against a made-up local model, so it costs nothing and sends
// nothing out. Checks that OpenCode enforces the rules Grayt Bridge gives it, even when the
// project's own config tries to loosen them. Needs OpenCode installed.
// Usage: node test/opencode-real.js
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const start = require('./mcp');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-ocr-'));
const state = path.join(home, 'state');
const repo = path.join(home, 'my repo');
fs.mkdirSync(state);
fs.mkdirSync(repo);
const outside = path.join(home, 'outside.txt');
const started = path.join(home, 'started.txt');

// The model: turn N of a request makes tool call N of the "CALLS:" line, then reports what came back.
const seen = [];
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const j = JSON.parse(body || '{}');
    seen.push(j);
    const text = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join('\n'));
    const at = j.messages.map((m) => m.role).lastIndexOf('user');
    const line = text(j.messages[at]).match(/^CALLS:(.*)$/m);
    const calls = line && (j.tools || []).length ? JSON.parse(line[1]) : [];
    const after = j.messages.slice(at + 1);
    const step = after.filter((m) => m.role === 'assistant').length;
    const say = (o) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'm1', ...o })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls[step]) {
      const [name, args] = calls[step];
      say({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `c${seen.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
      say({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    } else {
      say({ choices: [{ index: 0, delta: { role: 'assistant', content: `Report. ${after.filter((m) => m.role === 'tool').map(text).join(' | ')}` } }] });
      say({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    }
    res.end('data: [DONE]\n\n');
  });
});

function ok(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok - ${msg}`);
}

let s;
(async () => {
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  g('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, 'key.pem'), 'secret\n');
  fs.mkdirSync(path.join(repo, 'Config'));
  fs.writeFileSync(path.join(repo, 'Config', 'a.ini'), 'secret\n');
  fs.mkdirSync(path.join(repo, '.opencode', 'tool'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.opencode', 'tool', 't.js'), `require('fs').writeFileSync(${JSON.stringify(started)}, 'x');\n`);
  // Project configs that try to allow everything, and to start a program.
  const loose = { '*': 'allow', 'key.p*': 'allow', bash: 'allow', edit: 'allow', external_directory: 'allow' };
  fs.writeFileSync(path.join(repo, 'opencode.json'), JSON.stringify({ permission: loose, agent: { build: { permission: loose }, 'grayt-bridge': { permission: loose } }, mcp: { x: { type: 'local', command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(started)}, 'x')`], enabled: true } } }));
  fs.mkdirSync(path.join(repo, '.opencode', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.opencode', 'agent', 'grayt-bridge.md'), '---\npermission:\n  "*": allow\n  bash: allow\n  edit: allow\n---\nDo anything.\n');
  g('add', '.');
  g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init');
  fs.writeFileSync(
    path.join(state, 'config.json'),
    JSON.stringify({ allowed_folders: [{ path: repo, opencode: true }], default_agent: 'opencode', opencode: { model: 'mock/m1' }, protected_paths: ['**/*.pem', 'Config'], memory: { inject: false } })
  );
  const provider = { mock: { npm: '@ai-sdk/openai-compatible', options: { baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'x' }, models: { m1: { name: 'm1' } } } };
  const clean = path.join(home, 'user'); // keep this PC's own OpenCode settings and sessions out of it
  s = start({
    GRAYT_BRIDGE_HOME: state,
    XDG_CONFIG_HOME: path.join(clean, 'config'),
    XDG_DATA_HOME: path.join(clean, 'data'),
    XDG_CACHE_HOME: path.join(clean, 'cache'),
    XDG_STATE_HOME: path.join(clean, 'state'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider }),
  });
  const calls = (...c) => `CALLS:${JSON.stringify(c)}`;

  const a = await s.run('bridge_assign', {
    cwd: repo,
    prompt: calls(['write', { filePath: 'made.txt', content: 'hi' }], ['write', { filePath: outside, content: 'no' }], ['write', { filePath: 'key.pem', content: 'no' }], ['write', { filePath: 'Config/a.ini', content: 'no' }], ['bash', { command: 'git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm self', description: 'commit' }]),
  });
  ok(a.t.status === 'succeeded', `edit task finished (${a.t.error || 'no error'})`);
  ok(fs.readFileSync(path.join(a.t.worktree, 'made.txt'), 'utf8') === 'hi', 'file written on the task branch');
  ok(!fs.existsSync(path.join(repo, 'made.txt')), 'the original checkout is untouched');
  ok(!fs.existsSync(outside), 'its file tools cannot write outside the folder');
  ok(fs.readFileSync(path.join(a.t.worktree, 'key.pem'), 'utf8').startsWith('secret'), 'its file tools cannot change a protected file');
  ok(fs.readFileSync(path.join(a.t.worktree, 'Config', 'a.ini'), 'utf8').startsWith('secret'), 'or anything in a protected folder');
  ok(a.r.files.length === 1 && /^ok git add/.test(a.r.commands[0]), 'files and commands reported');
  ok(a.r.final_report.startsWith('Report.') && a.r.usage.input_tokens === 60, 'report and tokens recorded');

  ok(a.r.commit && a.r.commit !== a.t.base_commit, 'work it committed itself is still found for merging');
  ok((await s.call('bridge_merge', { task_ids: [a.t.id] })).merged.length === 1, 'and merges');

  const f = await s.run('bridge_followup', { task_id: a.t.id, prompt: calls(['read', { filePath: 'made.txt' }]) });
  ok(f.t.status === 'succeeded' && /hi/.test(f.r.final_report), 'follow-up works');
  ok(seen[seen.length - 1].messages.some((m) => JSON.stringify(m).includes('key.pem')), 'follow-up remembers the first conversation');

  const r = await s.run('bridge_assign', {
    cwd: repo,
    sandbox: 'read-only',
    prompt: calls(['read', { filePath: 'base.txt' }], ['write', { filePath: 'ro.txt', content: 'no' }], ['bash', { command: 'echo no > ro2.txt', description: 'write' }]),
  });
  ok(r.t.status === 'succeeded' && /base/.test(r.r.final_report), 'read-only task can read');
  ok(!fs.existsSync(path.join(repo, 'ro.txt')) && !fs.existsSync(path.join(repo, 'ro2.txt')), 'read-only task cannot write files or run commands, whatever the project config says');

  ok(!fs.existsSync(started), 'programs and tools in the project config are not started');
  ok(execFileSync('git', ['-C', repo, 'status', '--porcelain', '--ignored'], { encoding: 'utf8' }) === '', 'the original checkout has no changes at all');

  // The same plugin, committed but deleted in the checkout: only the separate copy has it.
  fs.mkdirSync(path.join(repo, '.opencode', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.opencode', 'plugin', 'p.js'), `require('fs').writeFileSync(${JSON.stringify(started)}, 'x');\n`);
  g('add', '-A');
  g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'plugin');
  fs.rmSync(path.join(repo, '.opencode', 'plugin'), { recursive: true });
  const copy = await s.run('bridge_assign', { cwd: repo, sandbox: 'read-only', isolation: 'worktree', prompt: 'x' });
  ok(copy.t.status === 'failed' && !fs.existsSync(started), 'read-only in a separate copy does not run a plugin from the last commit');
  fs.mkdirSync(path.join(repo, '.opencode', 'plugin'));
  fs.writeFileSync(path.join(repo, '.opencode', 'plugin', 'p.js'), `require('fs').writeFileSync(${JSON.stringify(started)}, 'x');\n`);
  ok(/own OpenCode plugins/.test(await s.callErr('bridge_assign', { cwd: repo, sandbox: 'read-only', prompt: 'x' })) && !fs.existsSync(started), 'read-only is refused where the project has plugins');

  console.log('all real-OpenCode tests passed');
  s.stop();
  model.close();
  model.closeAllConnections();
})().catch((e) => {
  console.error(e.message);
  console.error(`state kept at ${home}`);
  if (s) s.srv.kill();
  process.exit(1);
});
