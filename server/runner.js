// Detached per-task runner: waits for a free slot, runs the task's AI program, records the outcome.
// Usage: node runner.js <taskId>
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const S = require('./store');
const A = require('./agents');

const id = process.argv[2];
const dir = S.taskDir(id);
const cancelFlag = path.join(dir, 'cancel.flag');

function log(msg) {
  fs.appendFileSync(path.join(dir, 'runner.log'), `[${S.now()}] ${msg}\n`);
}

function claimSlot() {
  // Returns true when this task moved from queued to running.
  let refund = null;
  const claimed = S.withLock(() => {
    const t = S.readTask(id);
    if (!t || t.status !== 'queued') return 'gone';
    if (S.runningCount() >= S.maxParallel()) return false;
    const g = A.get(t.agent).allowance ? require('./limits').guard(S.loadConfig()) : { allowed: true };
    const agent = A.get(t.agent);
    if (!agent.sandboxed) {
      // The user may have withdrawn approval while this task waited.
      const rule = S.folderRule(t.approved_cwd || t.cwd, []);
      if (!rule || rule[agent.name] !== true) Object.assign(g, { allowed: false, message: `${agent.label} is no longer approved for ${t.approved_cwd || t.cwd}.` });
      const problem = t.sandbox === 'read-only' && agent.readOnlyProblem(t.cwd);
      if (g.allowed && problem) Object.assign(g, { allowed: false, message: problem });
    }
    if (!g.allowed) {
      S.updateTask(id, { status: 'failed', error: g.message, finished_at: S.now() });
      refund = t;
      return 'gone';
    }
    S.updateTask(id, { status: 'running', started_at: S.now() });
    return true;
  });
  // Nothing ran, so the task gives its place in the daily limit back (it takes the lock itself).
  if (refund) A.giveBackDaily(A.get(refund.agent), refund.model, A.dayOf(new Date(refund.created_at)));
  return claimed;
}

function git(cwd, args, extraEnv) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(extraEnv || {}) },
  }).trim();
}

// Snapshot of the folder (tracked + untracked, respecting .gitignore) stored as a hidden ref,
// so bridge_rollback can put the folder back. Only for git repos without worktree isolation.
function snapshot(t) {
  try {
    git(t.cwd, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { snapshot: null, snapshot_note: 'Folder is not a git repository; no rollback snapshot.' };
  }
  const top = git(t.cwd, ['rev-parse', '--show-toplevel']);
  const idx = path.join(dir, 'snapshot.index');
  const env = { GIT_INDEX_FILE: idx };
  try {
    let parent = [];
    try {
      parent = ['-p', git(top, ['rev-parse', 'HEAD'])];
      git(top, ['read-tree', 'HEAD'], env);
    } catch {}
    git(top, ['add', '-A'], env);
    const tree = git(top, ['write-tree'], env);
    const commit = git(top, ['commit-tree', tree, ...parent, '-m', `grayt-bridge snapshot before ${id}`], {
      GIT_AUTHOR_NAME: 'grayt-bridge', GIT_AUTHOR_EMAIL: 'grayt-bridge@localhost',
      GIT_COMMITTER_NAME: 'grayt-bridge', GIT_COMMITTER_EMAIL: 'grayt-bridge@localhost',
    });
    git(top, ['update-ref', `refs/grayt-bridge/${id}`, commit]);
    return { snapshot: commit, snapshot_repo: top };
  } catch (e) {
    return { snapshot: null, snapshot_note: `Snapshot failed: ${e.message.split('\n')[0]}` };
  } finally {
    try { fs.unlinkSync(idx); } catch {}
  }
}

// startHead is where the branch stood before this run.
function commitWorktree(t, startHead) {
  try {
    git(t.worktree, ['add', '-A']);
    if (!git(t.worktree, ['status', '--porcelain'])) {
      // Nothing left to commit, but an agent without a sandbox may have committed its work itself.
      const head = git(t.worktree, ['rev-parse', 'HEAD']);
      return { commit: head === startHead ? null : head };
    }
    git(t.worktree, ['-c', 'user.name=Grayt Bridge', '-c', 'user.email=grayt-bridge@localhost',
      'commit', '-q', '-m', `bridge: ${t.title}\n\nGrayt Bridge task ${t.id}`]);
    return { commit: git(t.worktree, ['rev-parse', 'HEAD']) };
  } catch (e) {
    log(`worktree commit failed: ${e.message}`);
    return { commit: null, commit_error: e.message.split('\n')[0] };
  }
}

function collectImages(t) {
  const L = require('./limits');
  const src = path.join(L.CODEX_HOME, 'generated_images', t.session_id || '__none__');
  const started = Date.parse(t.started_at || t.created_at) - 5000;
  const found = fs.existsSync(src)
    ? fs.readdirSync(src)
        .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
        .map((f) => path.join(src, f))
        .filter((p) => fs.statSync(p).mtimeMs >= started)
        .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
    : [];
  const img = t.image || {};
  fs.mkdirSync(img.out_dir, { recursive: true });
  const images = [];
  found.forEach((p, i) => {
    const ext = path.extname(p).toLowerCase();
    const words = img.name.split('-').filter(Boolean);
    const tokens = {
      name: img.name,
      Name: words.map((w) => w[0].toUpperCase() + w.slice(1)).join(''),
      name_snake: words.join('_'),
      nn: String(i + 1).padStart(2, '0'),
      id: t.id.slice(-6),
    };
    let base = (img.pattern || '{name}-{nn}-{id}').replace(/\{(\w+)\}/g, (m, k) => (k in tokens ? tokens[k] : m));
    if (fs.existsSync(path.join(img.out_dir, base + ext))) base += `-${tokens.id}`;
    const name = base + ext;
    const dest = path.join(img.out_dir, name);
    fs.copyFileSync(p, dest);
    const entry = { file: dest, source: p };
    if (img.target_size) {
      const r = postProcess(dest, img.target_size, img.fit || 'cover');
      Object.assign(entry, r);
    }
    images.push(entry);
  });
  // Index of every generated image with the prompt that made it.
  const index = path.join(img.out_dir, '_bridge_images.jsonl');
  for (const e of images) {
    fs.appendFileSync(index, JSON.stringify({ at: S.now(), task: t.id, file: path.basename(e.file), style: img.style || null, prompt: img.prompt, references: t.attach_images || [] }) + '\n');
  }
  return { images, image_index: images.length ? index : null };
}

function postProcess(file, size, fit) {
  const cfg = S.loadConfig();
  const py = cfg.python || 'python';
  try {
    const out = execFileSync(py, [path.join(__dirname, 'imgtool.py'), file, size, fit], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    return { resized: out.trim() };
  } catch (e) {
    return { resize_error: `Resize skipped (needs Python with Pillow): ${String(e.message).split('\n')[0]}` };
  }
}

// Runs one turn of the task's agent (new, or resuming its session). Resolves with { code, timedOut, stalled }.
function runAgent(t, promptText, label) {
  const adapter = A.get(t.agent);
  const agent = adapter.resolve();
  if (!agent) throw new Error(`${adapter.label} is not installed.`);
  const resultFile = path.join(dir, 'result.md');
  const args = [...agent.pre, ...adapter.buildArgs(t, { resultFile, shell: !!agent.shell })];
  log(`spawn${label ? ` (${label})` : ''} ${agent.cmd} ${args.join(' ')}`);
  const out = fs.openSync(path.join(dir, 'events.jsonl'), 'a');
  const err = fs.openSync(path.join(dir, 'stderr.log'), 'a');
  const child = spawn(agent.cmd, args, {
    cwd: t.cwd,
    stdio: ['pipe', 'pipe', err],
    windowsHide: true,
    shell: !!agent.shell,
    env: { ...process.env, ...adapter.env(t) },
  });
  S.updateTask(id, { agent_pid: child.pid });
  child.stdin.on('error', () => {});
  child.stdin.end(promptText);

  let lastOutput = Date.now();
  let buf = '';
  let session = null;
  let last = { message: null, text: '' }; // the agent's latest message, for agents that don't write the report
  child.stdout.on('data', (chunk) => {
    lastOutput = Date.now();
    fs.writeSync(out, chunk);
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const ev = JSON.parse(line);
        const got = adapter.readEvent(ev);
        if (got.session && got.session !== session) {
          session = got.session;
          S.updateTask(id, { session_id: session });
        }
        if (got.usage) {
          // Add up usage across the first run and any automatic retry.
          const prev = S.readTask(id).usage_runs || [];
          const runs = [...prev, got.usage];
          const total = {};
          for (const u of runs) for (const [k, v] of Object.entries(u)) if (typeof v === 'number') total[k] = (total[k] || 0) + v;
          S.updateTask(id, { usage: total, usage_runs: runs });
        }
        if (got.text) {
          last = got.text.message === last.message ? { ...last, text: `${last.text}\n${got.text.text}` } : { ...got.text };
        }
        if (got.error) S.updateTask(id, { error: got.error });
      } catch {}
    }
  });

  const cfg = S.loadConfig();
  const limitMin = Number(cfg.task_timeout_minutes || 60);
  const stallMin = Number(cfg.stall_minutes || 20);
  let timedOut = false;
  let stalled = false;
  const kill = () => {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGTERM');
    } catch {}
  };
  const timer = setTimeout(() => {
    timedOut = true;
    log(`timeout after ${limitMin} min; killing ${adapter.label}`);
    kill();
  }, limitMin * 60000);
  // A process that prints nothing for stall_minutes is treated as hung.
  const watch = setInterval(() => {
    if (stallMin > 0 && Date.now() - lastOutput > stallMin * 60000) {
      stalled = true;
      log(`no output for ${stallMin} min; killing ${adapter.label}`);
      clearInterval(watch);
      kill();
    }
    if (fs.existsSync(cancelFlag)) kill();
  }, 5000);

  return new Promise((res) => {
    child.on('error', (e) => {
      log(`spawn error: ${e.message}`);
      S.updateTask(id, { error: `Could not start ${adapter.label}: ${e.message}` });
    });
    child.on('close', (c) => {
      clearTimeout(timer);
      clearInterval(watch);
      try { fs.closeSync(out); fs.closeSync(err); } catch {}
      if (timedOut) S.updateTask(id, { error: `Timed out after ${limitMin} minutes (task_timeout_minutes).` });
      else if (stalled) S.updateTask(id, { error: `${adapter.label} printed nothing for ${stallMin} minutes and was stopped (stall_minutes).` });
      if (!adapter.writesResult && c === 0 && last.text) fs.writeFileSync(resultFile, last.text);
      res({ code: c === null ? -1 : c, timedOut, stalled });
    });
  });
}

// Runs the project's check command (tests/lint) in the task folder. Never throws.
function runCheck(t) {
  const cmd = t.check_command;
  const minutes = Number(S.loadConfig().check_timeout_minutes || 10);
  const started = Date.now();
  let output = '';
  let passed = false;
  let exitCode = null;
  try {
    output = execFileSync(cmd, {
      cwd: t.cwd,
      shell: true,
      encoding: 'utf8',
      windowsHide: true,
      timeout: minutes * 60000,
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    passed = true;
    exitCode = 0;
  } catch (e) {
    exitCode = typeof e.status === 'number' ? e.status : -1;
    output = `${e.stdout || ''}${e.stderr || ''}` || e.message;
    if (e.signal || e.code === 'ETIMEDOUT') output += `\n[check stopped after ${minutes} minutes]`;
  }
  const tailText = String(output).trimEnd().split('\n').slice(-80).join('\n').slice(-8000);
  fs.appendFileSync(path.join(dir, 'check.log'), `[${S.now()}] $ ${cmd}\n${output}\n[exit ${exitCode}]\n\n`);
  log(`check "${cmd}" exit=${exitCode}`);
  return { command: cmd, passed, exit_code: exitCode, seconds: Math.round((Date.now() - started) / 1000), output_tail: tailText };
}

function usagePercent(t) {
  if (!A.get(t.agent).allowance) return null;
  try {
    const u = require('./limits').read();
    return u.known ? u.remaining_percent : null;
  } catch {
    return null;
  }
}

async function main() {
  S.updateTask(id, { runner_pid: process.pid });
  log(`runner started pid=${process.pid}`);

  // Wait for a slot (queue).
  for (;;) {
    if (fs.existsSync(cancelFlag)) {
      S.updateTask(id, { status: 'cancelled', finished_at: S.now() });
      log('cancelled while queued');
      return;
    }
    const r = claimSlot();
    if (r === 'gone') return;
    if (r) break;
    await new Promise((res) => setTimeout(res, 3000));
  }

  let t = S.readTask(id);
  if (!t.worktree && t.sandbox !== 'read-only') S.updateTask(id, snapshot(t));
  let startHead = t.base_commit;
  try {
    if (t.worktree) startHead = git(t.worktree, ['rev-parse', 'HEAD']);
  } catch {}
  S.updateTask(id, { usage_percent_before: usagePercent(t) });

  let run = await runAgent(t, fs.readFileSync(path.join(dir, 'prompt.md')));
  const resultFile = path.join(dir, 'result.md');
  let hasResult = fs.existsSync(resultFile);
  let cancelled = fs.existsSync(cancelFlag);
  let status = cancelled ? 'cancelled' : run.code === 0 && hasResult ? 'succeeded' : 'failed';
  const patch = {};

  // Auto test/lint: run the check; on failure send the agent one automatic fix-up turn, then re-check.
  t = S.readTask(id);
  if (status === 'succeeded' && t.check_command && !t.dry_run && t.kind !== 'image') {
    const attempts = [runCheck(t)];
    const retries = Math.max(0, Math.min(3, Number(t.check_retries ?? 1)));
    for (let i = 0; i < retries && !attempts[attempts.length - 1].passed && t.session_id; i++) {
      // The check command may have added a plugin since the first start.
      const agent = A.get(t.agent);
      const problem = !agent.sandboxed && t.sandbox === 'read-only' && agent.readOnlyProblem(t.cwd);
      if (problem) {
        attempts[attempts.length - 1].output_tail += `\n[No automatic fix-up turn: ${problem}]`;
        break;
      }
      fs.copyFileSync(resultFile, path.join(dir, `result.attempt${i + 1}.md`));
      fs.rmSync(resultFile, { force: true });
      const last = attempts[attempts.length - 1];
      const fix =
        `Grayt Bridge ran the project's check command after your work and it failed.\n\n` +
        `Command: ${last.command}\nExit code: ${last.exit_code}\nLast lines of output:\n\`\`\`\n${last.output_tail}\n\`\`\`\n\n` +
        'Fix the cause (do not weaken or skip the checks), run the command yourself to confirm it passes, then end with the same short report as before.';
      run = await runAgent({ ...t, resume_session: t.session_id, attach_images: [] }, fix, `check retry ${i + 1}`);
      cancelled = fs.existsSync(cancelFlag);
      hasResult = fs.existsSync(resultFile);
      if (cancelled || run.code !== 0 || !hasResult) {
        status = cancelled ? 'cancelled' : 'failed';
        break;
      }
      attempts.push(runCheck(S.readTask(id)));
    }
    const final = attempts[attempts.length - 1];
    patch.check = { command: final.command, passed: final.passed, attempts: attempts.length, exit_code: final.exit_code, output_tail: final.output_tail };
    if (!final.passed && status === 'succeeded') patch.check_failed = true;
  }

  const code = run.code;
  Object.assign(patch, { status, exit_code: code, finished_at: S.now(), usage_percent_after: usagePercent(t) });

  if (status === 'succeeded') {
    const fresh = S.readTask(id);
    // Worktree tasks: the agent is told not to commit (and Codex's sandbox keeps .git read-only), so the bridge commits.
    if (fresh.worktree) Object.assign(patch, commitWorktree(fresh, startHead));
    // Image tasks: collect what Codex generated into the assets folder.
    if (fresh.kind === 'image') {
      const img = collectImages(fresh);
      Object.assign(patch, img);
      if (!img.images.length) {
        status = patch.status = 'failed';
        patch.error = 'Codex finished but no generated images were found.';
      }
    }
  }
  if (status === 'failed' && !S.readTask(id).error) patch.error = `${A.get(t.agent).label} exited with code ${code}${code === 0 ? ' but gave no final report' : ''}; see stderr.log`;
  const done = S.updateTask(id, patch);
  log(`finished status=${status} code=${code}`);
  const report = fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : '';
  require('./memory').saveTaskOutcome(done, report);
  // Notification feed read by the plugin's prompt hook (and anything else that wants it).
  fs.appendFileSync(
    path.join(S.HOME, 'notifications.jsonl'),
    JSON.stringify({ at: S.now(), id, status, title: done.title, cwd: done.cwd, memory_project: done.memory_project, requested_by: done.requested_by || null, check_failed: !!done.check_failed }) + '\n'
  );
  try {
    require('./dashboard').write();
  } catch {}
}

main().catch((e) => {
  try {
    log(`runner crash: ${e.stack || e}`);
    S.updateTask(id, { status: 'failed', error: `Runner crashed: ${e.message}`, finished_at: S.now() });
  } catch {}
  process.exit(1);
});
