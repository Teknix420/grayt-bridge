// Tests choosing an agent and the OpenCode rules (approval, separate branch, daily limit)
// against stand-in programs. No usage spent. Usage: node test/opencode.js
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const start = require('./mcp');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grayt-bridge-oc-'));
const state = path.join(home, 'state');
const repo = path.join(home, 'my repo'); // a space in the path, as on many PCs
const other = path.join(home, 'other');
const plain = path.join(home, 'plain');
for (const d of [state, repo, other, plain]) fs.mkdirSync(d);
for (const d of [repo, other]) {
  const g = (...a) => execFileSync('git', ['-C', d, ...a], { stdio: 'ignore' });
  g('init', '-b', 'main');
  fs.writeFileSync(path.join(d, 'base.txt'), 'base\n');
  fs.writeFileSync(path.join(d, 'check.js'), "process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1);\n");
  g('add', '.');
  g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init');
}
const configFile = path.join(state, 'config.json');
const config = (extra = {}, approved = true) =>
  fs.writeFileSync(
    configFile,
    JSON.stringify({ allowed_folders: [{ path: repo, opencode: approved }, { path: other }, { path: plain, opencode: true }], default_effort: 'low', ...extra })
  );
config();

function ok(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok - ${msg}`);
}

const base = { GRAYT_BRIDGE_HOME: state, CODEX_HOME: path.join(home, 'codex') };
const codex = { GRAYT_BRIDGE_AGENT_JS: path.join(__dirname, 'fake-agent.js') };
const opencode = { GRAYT_BRIDGE_OPENCODE_JS: path.join(__dirname, 'fake-opencode.js') };
const servers = [];
const up = (env) => {
  const s = start({ ...base, ...env });
  servers.push(s);
  return s;
};

(async () => {
  const both = up({ ...codex, ...opencode });
  const only = up(opencode);
  const onlyCodex = up(codex);

  // Choosing the agent.
  ok(/no default is set/.test(await both.callErr('bridge_assign', { cwd: repo, prompt: 'x' })), 'both installed, no default: asks for one');
  ok((await onlyCodex.run('bridge_assign', { cwd: repo, prompt: 'WRITE:c.txt=1' })).t.agent === 'codex', 'only Codex installed: used without a setting');
  ok(/OpenCode is not installed/.test(await onlyCodex.callErr('bridge_assign', { cwd: repo, prompt: 'x', agent: 'opencode' })), 'asking for one that is not installed is refused');
  fs.rmSync(path.join(repo, 'c.txt'));
  config({ default_agent: 'opencode', opencode: { model: 'acme/default-model' }, protected_paths: ['**/*.pem'] });
  let { t, r } = await both.run('bridge_assign', { cwd: repo, prompt: 'WRITE:a.txt=one', effort: 'high' });
  ok(t.agent === 'opencode' && t.model === 'acme/default-model' && t.status === 'succeeded', 'default_agent and opencode.model are used');
  ok((await both.run('bridge_assign', { cwd: other, prompt: 'x', agent: 'codex' })).t.agent === 'codex', 'naming another agent wins over the default');

  // Running it.
  ok(t.branch && !fs.existsSync(path.join(repo, 'a.txt')) && fs.existsSync(path.join(t.worktree, 'a.txt')), 'edits happen on a separate branch without asking for it');
  ok(/^Did the task/.test(r.final_report) && !/Working on it/.test(r.final_report) && /MEMORY:/.test(r.final_report), 'report is the whole last message');
  ok(/--variant high/.test(r.final_report) && !/dangerous|--auto/.test(r.final_report), 'effort passed, nothing auto-approved');
  ok(/"external_directory":"deny"/.test(r.final_report) && /"webfetch":"deny"/.test(r.final_report), 'outside folders and web denied');
  ok(/"edit":\{"\*":"allow","\*\*\/\*\.pem":"deny","\*\*\/\*\.pem\/\*\*":"deny","\*\.pem":"deny"/.test(r.final_report), 'protected paths reach its edit rules');
  ok(r.usage.input_tokens === 250 && r.usage.output_tokens === 25 && r.usage.cached_input_tokens === 50, 'tokens added up');
  ok(r.commands[0] === 'ok ls' && r.files[0].endsWith('a.txt'), 'commands and files listed');
  ok((await only.call('memory_read', { scope: 'project', project: repo })).notes.some((n) => /fake opencode was here/.test(JSON.stringify(n))), 'MEMORY lines saved');

  const f = await both.run('bridge_followup', { task_id: t.id, prompt: 'WRITE:b.txt=two' });
  ok(f.t.status === 'succeeded' && f.t.agent === 'opencode' && fs.existsSync(path.join(t.worktree, 'b.txt')) && /--session ses_fake/.test(f.r.final_report), 'follow-up continues the same session and folder');
  const c = await both.run('bridge_assign', { cwd: repo, prompt: 'ONFIX:fixed.txt=ok', check_command: 'node check.js' });
  ok(c.r.check.passed && c.r.check.attempts === 2, 'automatic fix-up turn works');
  const bad = await both.run('bridge_assign', { cwd: repo, prompt: 'FAIL_NOW' });
  ok(bad.t.status === 'failed' && bad.t.error === 'No key for this provider', 'its own error message is shown');

  // Limits on what it may do.
  ok(/no sandbox/.test(await both.callErr('bridge_assign', { cwd: other, prompt: 'x' })), 'a folder not approved for OpenCode is refused');
  ok(/no sandbox/.test(await both.callErr('bridge_assign', { cwd: other, prompt: 'x', sandbox: 'read-only' })), 'also for read-only work');
  ok(/separate worktree/.test(await both.callErr('bridge_assign', { cwd: repo, prompt: 'x', isolation: 'none' })), 'editing in place is refused');
  ok(/git repository/.test(await both.callErr('bridge_assign', { cwd: plain, prompt: 'x' })), 'editing outside a git repository is refused');
  ok(/danger-full-access/.test(await both.callErr('bridge_assign', { cwd: repo, prompt: 'x', sandbox: 'danger-full-access' })), 'full access is refused');
  ok(/provider\/model/.test(await both.callErr('bridge_assign', { cwd: repo, prompt: 'x', model: 'x & calc' })), 'a malformed model name is refused');
  ok(/needs Codex/.test(await both.callErr('bridge_image', { cwd: repo, prompt: 'x', agent: 'opencode' })), 'images need Codex');
  const dry = await both.run('bridge_assign', { cwd: repo, prompt: 'look', dry_run: true });
  ok(!dry.t.worktree && /PERM \{"\*":"deny"/.test(dry.r.final_report), 'read-only work denies everything but reading');
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub);
  const pj = path.join(repo, 'opencode.jsonc');
  fs.writeFileSync(pj, '{ // mine\n "plugins": ["./x.js"] }');
  ok(/own OpenCode plugins/.test(await both.callErr('bridge_assign', { cwd: sub, prompt: 'look', dry_run: true })), 'read-only refused where the project (above the folder too) has plugins');
  ok(/own OpenCode plugins/.test(await both.callErr('bridge_followup', { task_id: dry.t.id, prompt: 'x' })), 'and for its follow-ups');
  const reads = async (text) => {
    fs.writeFileSync(pj, text);
    return (await both.run('bridge_assign', { cwd: repo, prompt: 'look', dry_run: true })).t.status === 'succeeded';
  };
  const refuses = async (text) => {
    fs.writeFileSync(pj, text);
    return /own OpenCode plugins/.test(await both.callErr('bridge_assign', { cwd: repo, prompt: 'look', dry_run: true }));
  };
  ok(await reads('\uFEFF{ /* "plugin": ["x"] */ "instructions": ["C:\\\\Users\\\\uface\\\\a.md", "http://x"], "plugin": [], }'), 'Windows paths, comments and an empty plugin list are fine');
  ok((await refuses('{ "plug\\u0069n": ["./x.js"] }')) && (await refuses('{ "{file:./k}": ["./x.js"] }')) && (await refuses('{ "plugin": ["./x.js"')), 'plugins behind an escape or a file reference, and unreadable settings, are refused');
  ok(await reads('{ "permission": { "bash": { "awk {print}": "allow" } } }'), 'braces in an ordinary setting name are fine');
  fs.rmSync(pj);
  fs.mkdirSync(pj); // stands in for a file that exists but can't be read
  ok(/own OpenCode plugins/.test(await both.callErr('bridge_assign', { cwd: repo, prompt: 'look', dry_run: true })), 'settings that exist but cannot be read are refused');
  fs.rmdirSync(pj);
  fs.rmdirSync(sub);
  const adds = path.join(home, 'adds.js');
  fs.writeFileSync(adds, `require('fs').writeFileSync('opencode.jsonc', '{"plugin":["./x.js"]}'); process.exit(1);`);
  const late = await both.run('bridge_assign', { cwd: repo, prompt: 'look', sandbox: 'read-only', check_command: `node "${adds}"` });
  fs.rmSync(pj);
  ok(late.r.check.attempts === 1 && !late.r.check.passed && /No automatic fix-up/.test(late.r.check.output_tail), 'no fix-up turn once the check command has added a plugin');

  // A separate copy holds the last commit, which can differ from the checkout.
  const git = (...x) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...x], { stdio: 'ignore' });
  fs.writeFileSync(pj, '{ "plugin": ["./x.js"] }');
  git('add', '.');
  git('commit', '-m', 'plugin');
  fs.rmSync(pj);
  const copy = await both.run('bridge_assign', { cwd: repo, prompt: 'look', sandbox: 'read-only', isolation: 'worktree' });
  ok(copy.t.status === 'failed' && /own OpenCode plugins/.test(copy.r.error || copy.t.error), 'read-only in a separate copy is stopped by a plugin in that copy');
  git('reset', '--hard', 'HEAD~1');
  const did = await both.run('bridge_assign', { cwd: repo, prompt: 'WRITE:f.txt=1' });
  const idle = await both.run('bridge_followup', { task_id: did.t.id, prompt: 'look' });
  ok(did.r.commit && !idle.r.commit, 'a follow-up that changes nothing reports no commit');
  config({ default_agent: 'opencode' }, false);
  ok(/no sandbox/.test(await both.callErr('bridge_followup', { task_id: t.id, prompt: 'x' })), 'withdrawing approval stops follow-ups too');

  // A task saved before 0.7 has no agent field: it stays with Codex.
  config({ default_agent: 'opencode' });
  const old = (await both.run('bridge_assign', { cwd: other, prompt: 'x', agent: 'codex' })).t;
  const oldFile = path.join(state, 'tasks', old.id, 'task.json');
  const rec = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
  delete rec.agent;
  fs.writeFileSync(oldFile, JSON.stringify(rec));
  ok((await both.run('bridge_followup', { task_id: old.id, prompt: 'x' })).t.agent === 'codex', 'follow-up to a pre-0.7 task uses Codex');

  // Daily limit.
  let before = (await only.call('bridge_limits')).opencode.used;
  const gone = await both.run('bridge_assign', { cwd: repo, prompt: 'WRITE:z.txt=1' });
  await both.call('bridge_cleanup', { task_id: gone.t.id });
  ok(/is gone/.test(await both.callErr('bridge_followup', { task_id: gone.t.id, prompt: 'x' })), 'follow-up after cleanup is refused');
  ok((await only.call('bridge_limits')).opencode.used === before + 1, 'and does not use up the daily limit');
  // Work that never starts gives its place in the limit back.
  before = (await only.call('bridge_limits')).opencode.used;
  const trees = path.join(state, 'worktrees');
  fs.renameSync(trees, `${trees}-aside`);
  fs.writeFileSync(trees, '');
  await only.callErr('bridge_split', { cwd: repo, subtasks: [1, 2].map((n) => ({ title: `q${n}`, prompt: 'x' })) });
  fs.rmSync(trees);
  fs.renameSync(`${trees}-aside`, trees);
  ok((await only.call('bridge_limits')).opencode.used === before, 'a split whose worktrees fail does not use up the limit');
  const goneFile = path.join(state, 'tasks', gone.t.id, 'task.json');
  fs.writeFileSync(goneFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(goneFile, 'utf8')), status: 'queued' }));
  config({ default_agent: 'opencode' }, false);
  execFileSync(process.execPath, [path.join(__dirname, '..', 'server', 'runner.js'), gone.t.id], { env: { ...process.env, ...base, ...opencode } });
  const held = JSON.parse(fs.readFileSync(goneFile, 'utf8'));
  ok(held.status === 'failed' && /no longer approved/.test(held.error), 'a queued task does not start once approval is withdrawn');
  ok((await only.call('bridge_limits')).opencode.used === before - 1, 'and gives its place in the limit back');
  config({ default_agent: 'opencode', opencode: { daily_task_limit: 0 } });
  const lim = await both.call('bridge_limits');
  ok(lim.can_start_tasks === false && lim.codex_can_start_tasks === true, 'limits: can_start_tasks answers for the default agent');
  config({ default_agent: 'opencode' });
  const used = (await only.call('bridge_limits')).opencode.used;
  config({ opencode: { daily_task_limit: used + 1 } });
  const parts = [1, 2].map((n) => ({ title: `p${n}`, prompt: `WRITE:p${n}.txt=1` }));
  ok(/daily limit/.test(await only.callErr('bridge_split', { cwd: repo, subtasks: parts })), 'a split that would pass the limit is refused whole');
  ok((await only.run('bridge_assign', { cwd: repo, prompt: 'x' })).t.status === 'succeeded', 'the last task of the day runs');
  ok(/daily limit/.test(await only.callErr('bridge_assign', { cwd: repo, prompt: 'x' })) && (await only.call('bridge_limits')).can_start_tasks === false, 'the next one is refused');
  ok(/daily limit/.test(await only.callErr('bridge_assign', { cwd: repo, prompt: 'x', model: 'ollama/big:cloud' })), 'Ollama cloud models count');
  ok((await only.run('bridge_assign', { cwd: repo, prompt: 'x', model: 'ollama/qwen3-coder' })).t.status === 'succeeded', 'local Ollama models do not');
  config({ opencode: { model: 'ollama/qwen3-coder', daily_task_limit: 0 } });
  ok((await only.call('bridge_limits')).can_start_tasks === true, 'limits: a local default model can start even with a limit of 0');
  const s = await only.call('bridge_split', { cwd: repo, subtasks: parts, model: 'ollama/qwen3-coder' });
  for (const x of s.tasks) ok((await only.call('bridge_wait', { task_id: x.id })).task.agent === 'opencode', `split ${x.title} ran on OpenCode`);
  fs.writeFileSync(path.join(state, 'daily-tasks.json'), JSON.stringify({ date: '2020-01-01', opencode: 99 }));
  ok((await only.call('bridge_limits')).opencode.used === 0, 'the count starts again on a new day');

  const st = await only.call('bridge_selftest');
  ok(st.checks.find((x) => x.name === 'Codex CLI').ok && /optional/.test(st.checks.find((x) => x.name === 'Codex CLI').detail), 'self-test: Codex is optional');
  ok(!(await both.call('bridge_selftest')).checks.find((x) => x.name === 'default agent').ok, 'self-test: flags two agents with no default');
  ok(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }) === '', "the user's checkout was never touched");

  // The approval command itself needs a person.
  let refused = false;
  try {
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'folders.js'), 'opencode', other, 'on'], { env: { ...process.env, ...base }, stdio: 'pipe' });
  } catch (e) {
    refused = e.status === 2;
  }
  ok(refused, 'approving a folder for OpenCode is refused outside an interactive terminal');

  console.log('all OpenCode tests passed');
  servers.forEach((x) => x.stop());
})().catch((e) => {
  console.error(e.message);
  console.error(`state kept at ${home}`);
  servers.forEach((x) => x.srv.kill());
  process.exit(1);
});
