// Tests images, rollback, protected paths, dry run, limits and self-test against real agent.
// Usage: node test/extras.js [--no-image]
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-x-'));
const repo = path.join(home, 'game');
fs.mkdirSync(repo);
fs.mkdirSync(path.join(home, 'state'));
fs.writeFileSync(
  path.join(home, 'state', 'config.json'),
  JSON.stringify({ allowed_folders: [{ path: repo, asset_preset: 'unreal', protected_paths: ['config/**'] }], default_effort: 'low' })
);
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
g('init', '-b', 'main');
g('config', 'user.email', 'test@example.invalid');
g('config', 'user.name', 'test');
fs.mkdirSync(path.join(repo, 'config'));
fs.writeFileSync(path.join(repo, 'config', 'game.ini'), 'speed=1\n');
fs.writeFileSync(path.join(repo, 'main.txt'), 'original\n');
g('add', '.');
g('commit', '-m', 'init');
fs.writeFileSync(path.join(repo, 'scratch.txt'), 'uncommitted user work\n'); // must survive rollback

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

  const lim = await call('bridge_limits', {});
  ok(lim.known && typeof lim.remaining_percent === 'number', `limits: ${lim.remaining_percent}% left, can_start=${lim.can_start_tasks}`);
  const st = await call('bridge_selftest', {});
  console.log(st.checks.map((c) => `   ${c.ok ? 'ok ' : 'NO '} ${c.name}: ${c.detail}`).join('\n'));

  const dry = await call('bridge_assign', { cwd: repo, dry_run: true, prompt: 'Plan how to rename main.txt to readme.txt.', wait_seconds: 300 });
  ok(dry.task.status === 'succeeded' && dry.task.sandbox === 'read-only', 'dry run is read-only and finishes');
  ok(fs.existsSync(path.join(repo, 'main.txt')), 'dry run changed nothing');

  const t = await call('bridge_assign', {
    cwd: repo,
    prompt: 'Change main.txt to contain the single line "changed", create new.txt containing "new", and set speed=2 in config/game.ini.',
    wait_seconds: 300,
  });
  ok(t.task.status === 'succeeded', `edit task (${t.task.seconds}s)`);
  ok(fs.readFileSync(path.join(repo, 'config', 'game.ini'), 'utf8').includes('speed=1'), 'The agent respected the protected path');
  // Simulate a violation to check the detector.
  fs.writeFileSync(path.join(repo, 'config', 'game.ini'), 'speed=9\n');
  const r = await call('bridge_result', { task_id: t.task.id });
  ok((r.PROTECTED_PATHS_CHANGED || []).includes('config/game.ini'), 'protected path change flagged');
  ok(/snapshot/i.test(r.rollback || ''), 'snapshot recorded');
  const rb = await call('bridge_rollback', { task_id: t.task.id });
  ok(fs.readFileSync(path.join(repo, 'main.txt'), 'utf8').trim() === 'original', 'rollback restored main.txt');
  ok(!fs.existsSync(path.join(repo, 'new.txt')), 'rollback removed new.txt');
  ok(fs.readFileSync(path.join(repo, 'config', 'game.ini'), 'utf8').includes('speed=1'), 'rollback restored protected file');
  ok(fs.existsSync(path.join(repo, 'scratch.txt')), 'rollback kept pre-existing uncommitted file');
  console.log('   removed:', rb.removed_new_files);

  if (!process.argv.includes('--no-image')) {
    const im = await call('bridge_image', {
      cwd: repo,
      prompt: 'A small glowing blue crystal on a plain dark background, no text.',
      name: 'blue crystal',
      count: 1,
      style: 'game-concept',
      target_size: '512x512',
      wait_seconds: 400,
    });
    ok(im.task.status === 'succeeded', `image task (${im.task.status}, ${im.task.seconds}s) ${im.task.error || ''}`);
    const ir = await call('bridge_result', { task_id: im.task.id });
    ok(ir.images.length === 1, `image saved: ${ir.images[0] && ir.images[0].file}`);
    ok(/Content[\\/]Generated[\\/]Textures[\\/]T_BlueCrystal_01\.png$/.test(ir.images[0].file), 'unreal preset path and naming');
    ok(/-> 512x512/.test(ir.images[0].resized || ''), `resized (${ir.images[0].resized || ir.images[0].resize_error})`);
    ok(fs.existsSync(ir.image_index), 'prompt index written');
  }

  srv.stdin.end();
  console.log(`state kept at ${home}`);
})().catch((e) => {
  console.error(e.message);
  srv.kill();
  process.exit(1);
});
