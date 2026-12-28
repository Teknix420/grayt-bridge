#!/usr/bin/env node
// Grayt Bridge MCP server (stdio, no dependencies).
// Lets Claude sessions hand coding tasks to the AI programs on this PC (Codex, OpenCode) and collect the results.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const S = require('./store');
const M = require('./memory');
const TEMPLATES = require('./templates');
const L = require('./limits');
const A = require('./agents');

const VERSION = require('../package.json').version;
const RUNNER = path.join(__dirname, 'runner.js');
const MAX_WAIT = 540;

// ---------- helpers ----------

function preamble(t, { template, memoryText }) {
  const lines = [
    'You are a coding agent, taking a task handed to you by Claude (Anthropic) through Grayt Bridge.',
    `Work only inside this folder: ${t.cwd}`,
  ];
  if (t.branch) {
    lines.push(`This folder is a git worktree on branch ${t.branch}, made for this task. Do not run git commit or push: Grayt Bridge commits your changes to that branch when you finish.`);
  } else lines.push('Do not commit or push unless the task explicitly says so.');
  if (t.protected_paths && t.protected_paths.length) {
    lines.push(`Never modify these protected paths (relative to the project root): ${t.protected_paths.join(', ')}`);
  }
  if (t.group_note) lines.push(t.group_note);
  if (t.check_command && !t.dry_run) {
    lines.push(`When you finish, Grayt Bridge runs this check command in the folder: ${t.check_command}. Run it yourself before you finish and make it pass.`);
  }
  if (t.dry_run) {
    lines.push('DRY RUN: do not change any files. Investigate, then describe exactly what you would change (files, edits, commands) and why.');
  }
  lines.push(
    'Do not publish anything, delete data outside the task, or install software globally unless the task explicitly says so.',
    'Claude will review and test everything you change, so keep changes focused on the task.',
    '',
    'When you finish, end with a short report:',
    '1. What you changed (files and why).',
    '2. How you tested it, and how Claude can test it.',
    '3. Anything unfinished, risky, or that needs a decision.',
    'If you learned a lasting fact about this project that future tasks should know (a convention, a gotcha, a command),',
    'add it as a line starting with "MEMORY: ". It will be saved to the shared project memory.',
    ''
  );
  if (memoryText) lines.push(memoryText);
  if (template) lines.push(`--- TEMPLATE: ${template} ---`, TEMPLATES[template].text, '');
  lines.push('--- TASK ---', '');
  return lines.join('\n');
}

function makeWorktree(task, cwd) {
  let top;
  try {
    top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw new Error('isolation "worktree" needs cwd to be inside a git repository.');
  }
  try {
    execFileSync('git', ['-C', top, 'rev-parse', '--verify', 'HEAD'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    throw new Error('isolation "worktree" needs at least one commit in the repository.');
  }
  const rel = path.relative(top, cwd);
  const branch = `bridge/${task.id}`;
  const wt = path.join(S.HOME, 'worktrees', `${path.basename(top)}-${task.id}`);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  execFileSync('git', ['-C', top, 'worktree', 'add', '-b', branch, wt, 'HEAD'], { windowsHide: true, stdio: 'ignore' });
  const base = execFileSync('git', ['-C', top, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  return { worktree: wt, branch, base_commit: base, repo: top, cwd: path.join(wt, rel) };
}

function canWorktree(cwd) {
  try {
    execFileSync('git', ['-C', cwd, 'rev-parse', '--verify', 'HEAD'], { windowsHide: true, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function launch(task, promptText) {
  S.ensureDirs();
  const dir = S.taskDir(task.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prompt.md'), promptText);
  S.writeTask(task);
  const child = spawn(process.execPath, [RUNNER, task.id], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  S.updateTask(task.id, { runner_pid: child.pid });
}

function mustTask(id) {
  const t = S.reconcile(S.readTask(id));
  if (!t) throw new Error(`No task with id ${id}. Use bridge_status to list tasks.`);
  return t;
}

function brief(t) {
  const dur = t.started_at
    ? Math.round(((t.finished_at ? Date.parse(t.finished_at) : Date.now()) - Date.parse(t.started_at)) / 1000)
    : null;
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    cwd: t.cwd,
    agent: t.agent || 'codex',
    effort: t.effort,
    ...(t.effort_requested ? { effort_note: `Asked for ${t.effort_requested}; lowered to ${t.effort} by max_effort in config.json.` } : {}),
    model: t.model || `(${A.get(t.agent).label} default)`,
    sandbox: t.sandbox,
    requested_by: t.requested_by || null,
    parent_task: t.parent_task || null,
    template: t.template || null,
    review: t.review || null,
    branch: t.branch || null,
    worktree: t.worktree || null,
    created_at: t.created_at,
    started_at: t.started_at || null,
    finished_at: t.finished_at || null,
    seconds: dur,
    error: t.error || null,
    group: t.group || null,
    check: t.check ? { command: t.check.command, passed: t.check.passed, attempts: t.check.attempts } : t.check_command ? { command: t.check_command, passed: null } : null,
  };
}

async function waitFor(id, seconds) {
  const end = Date.now() + Math.min(Math.max(0, seconds || 0), MAX_WAIT) * 1000;
  let t = mustTask(id);
  while (!S.FINAL.includes(t.status) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 2000));
    t = mustTask(id);
  }
  return t;
}

function readEvents(id) {
  const file = path.join(S.taskDir(id), 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function activity(id) {
  const commands = [];
  const files = new Set();
  const adapter = A.get((S.readTask(id) || {}).agent);
  for (const ev of readEvents(id)) {
    const { command: c, files: f } = adapter.readEvent(ev);
    if (c) commands.push(`${c.exit === 0 ? 'ok ' : `exit ${c.exit} `}${c.text.slice(0, 200)}`);
    for (const x of f || []) files.add(x);
  }
  return { commands, files: [...files] };
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function gitStatus(t) {
  if (!fs.existsSync(t.cwd)) return '(folder no longer exists)';
  try {
    const out = { status: git(t.cwd, ['status', '--short']) || '(clean)' };
    if (t.base_commit) {
      out.commits_since_base = git(t.cwd, ['log', '--oneline', `${t.base_commit}..HEAD`]) || '(none)';
      out.diff_stat_vs_base = git(t.cwd, ['diff', '--stat', t.base_commit]) || '(no changes)';
    }
    return out;
  } catch {
    return '(not a git repository)';
  }
}

function readIf(file, max = 60000) {
  if (!fs.existsSync(file)) return null;
  const s = fs.readFileSync(file, 'utf8');
  return s.length > max ? `${s.slice(0, max)}\n...[truncated]` : s;
}

function tail(file, lines) {
  const s = readIf(file, 2_000_000);
  return s ? s.trimEnd().split('\n').slice(-lines).join('\n') : null;
}

function killTree(pid) {
  if (!pid || !S.isAlive(pid)) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGTERM');
  } catch {}
}

// ---------- tools ----------

const effortDesc =
  'Reasoning effort: "low" for trivial edits, "medium" (default) for normal work, "high" for hard bugs or design-heavy work, "xhigh" only when truly needed The user\'s max_effort setting may lower it.';

const CHECK_PROPS = {
  check_command: {
    type: 'string',
    description:
      'Test/lint command to run in the task folder when the agent finishes (e.g. "npm test"). On failure the agent gets one automatic fix-up turn (check_retries in config). Default: the folder\'s check_command from config.',
  },
  check: { type: 'boolean', description: 'false skips the check command for this task.' },
};
const AGENT_PROPS = {
  agent: { type: 'string', enum: A.NAMES, description: 'Which AI does the work. Leave it out to use the user\'s default; pass it only when the user named one.' },
  model: { type: 'string', description: 'Optional model override; omit for the configured default. OpenCode models are written provider/model, e.g. "ollama/qwen3-coder" for a free model on this PC.' },
};

const USER_APPROVED = {
  type: 'boolean',
  description: 'Set true only after the user approved this task when the approval gate asked for it (large estimated cost/time or xhigh effort).',
};

const TOOLS = [
  {
    name: 'bridge_assign',
    description:
      'Hand a coding task to an AI coding program on this PC: the OpenAI Codex CLI or OpenCode (the "agent" below). OpenCode has no sandbox: it needs the user\'s approval per project and always edits on a separate branch. Runs in the background; returns a task id at once (or waits up to wait_seconds). Give the agent a self-contained brief: goal, files, constraints, and how to verify. You must review and test what it changes before reporting it as done.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The full task brief for the agent.' },
        cwd: { type: 'string', description: 'Absolute path of the folder the agent should work in. Omit it to use the project Claude Code has open right now.' },
        title: { type: 'string', description: 'Short label for the task list.' },
        effort: { type: 'string', enum: S.EFFORTS, description: effortDesc },
        ...AGENT_PROPS,
        sandbox: {
          type: 'string',
          enum: S.SANDBOXES,
          description: '"workspace-write" (default unless the user set default_sandbox): may edit files in cwd. "read-only": investigate/review only. "danger-full-access": no sandbox; only when the user asked for it.',
        },
        template: {
          type: 'string',
          enum: Object.keys(TEMPLATES),
          description: 'Optional task template (see bridge_templates); sets standard instructions and default effort/sandbox.',
        },
        isolation: {
          type: 'string',
          enum: ['none', 'worktree'],
          description:
            '"none" (default unless the user set default_isolation): the agent edits cwd directly. "worktree" (always used when OpenCode edits): the agent works in a new git worktree on branch bridge/<task id>, leaving your checkout untouched; merge the branch after review. Needs a git repo with a commit.',
        },
        include_memory: { type: 'boolean', description: 'Inject shared global + project memory into the brief (default true).' },
        dry_run: { type: 'boolean', description: 'Read-only: the agent plans the change and reports what it would do, changing nothing.' },
        requested_by: { type: 'string', description: 'Who is assigning (e.g. thread or project name), for the task list.' },
        wait_seconds: { type: 'number', description: `Optionally block up to this many seconds (max ${MAX_WAIT}) for the task to finish.` },
        ...CHECK_PROPS,
        user_approved: USER_APPROVED,
      },
      required: ['prompt'],
    },
  },
  {
    name: 'bridge_split',
    description:
      'Fan one plan out into 2-8 independent subtasks that run in parallel, each in its own git worktree and branch from the same commit. When they finish, review each, then call bridge_merge to combine the branches on one integration branch. Only split work whose parts do not depend on each other.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute path inside an approved git repository with at least one commit. Default: the project Claude Code has open.' },
        title: { type: 'string', description: 'Label for the whole group.' },
        shared_context: { type: 'string', description: 'Background every subtask needs (goal of the whole plan, conventions). Prepended to each subtask brief.' },
        subtasks: {
          type: 'array',
          minItems: 2,
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              prompt: { type: 'string', description: 'Self-contained brief for this part only.' },
              effort: { type: 'string', enum: S.EFFORTS },
              template: { type: 'string', enum: Object.keys(TEMPLATES) },
            },
            required: ['title', 'prompt'],
          },
        },
        effort: { type: 'string', enum: S.EFFORTS, description: effortDesc },
        ...AGENT_PROPS,
        requested_by: { type: 'string' },
        ...CHECK_PROPS,
        user_approved: USER_APPROVED,
      },
      required: ['subtasks'],
    },
  },
  {
    name: 'bridge_merge',
    description:
      'Merge the branches of finished worktree tasks (a bridge_split group, or any task_ids) onto a new integration branch bridge/merge-<id> in its own worktree. Your checkout is not touched. Conflicting branches are left out and listed. Optionally runs the check command on the merged result. Review it, then merge the integration branch yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Group id from bridge_split.' },
        task_ids: { type: 'array', items: { type: 'string' }, description: 'Or: the worktree tasks to merge, in order.' },
        ...CHECK_PROPS,
      },
    },
  },
  {
    name: 'bridge_second_opinion',
    description:
      'Ask the agent for an independent, read-only review of a diff (by default your uncommitted changes in cwd; or everything since base). It reports findings by severity with file:line and a failing scenario. Weigh its findings yourself: it can be wrong.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute path inside an approved git repository. Default: the project Claude Code has open.' },
        base: { type: 'string', description: 'Git ref to diff against (e.g. main, HEAD~3). Default: HEAD (uncommitted changes only).' },
        focus: { type: 'string', description: 'What to look hardest at, and what the change is meant to do.' },
        effort: { type: 'string', enum: S.EFFORTS, description: 'Default high.' },
        ...AGENT_PROPS,
        requested_by: { type: 'string' },
        wait_seconds: { type: 'number' },
        user_approved: USER_APPROVED,
      },
    },
  },
  {
    name: 'bridge_pr',
    description:
      'Push a reviewed task\'s branch (or a merged group\'s integration branch) to the git remote and open a GitHub pull request with the gh CLI. This publishes code: ask the user first, name the repo and branch, and only pass user_approved=true after they say yes. The task must be reviewed as approved.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        group: { type: 'string', description: 'A merged bridge_split group: opens a PR from its integration branch.' },
        title: { type: 'string' },
        body: { type: 'string', description: 'PR description. Default: the agent\'s report and your review notes.' },
        base: { type: 'string', description: 'Branch to merge into. Default: the remote\'s default branch.' },
        remote: { type: 'string', description: 'Default origin.' },
        draft: { type: 'boolean' },
        user_approved: { type: 'boolean', description: 'true only after the user said yes to pushing this branch and opening the PR.' },
      },
    },
  },
  {
    name: 'bridge_estimate',
    description:
      'Estimate time, tokens and share of Codex usage for a task (or a split into several), from this PC\'s past tasks of the same effort, and say whether the approval gate will ask for the user\'s OK.',
    inputSchema: {
      type: 'object',
      properties: {
        effort: { type: 'string', enum: S.EFFORTS },
        template: { type: 'string', enum: Object.keys(TEMPLATES) },
        agent: AGENT_PROPS.agent,
        kind: { type: 'string', enum: ['code', 'image'] },
        count: { type: 'number', description: 'Number of tasks (e.g. subtasks in a split). Default 1.' },
      },
    },
  },
  {
    name: 'bridge_dashboard',
    description: 'Write the local HTML dashboard (tasks, usage gauge, image gallery, memory) and return its path. It is also refreshed after every task.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_image',
    description:
      'Have Codex generate images with its built-in image model. Grayt Bridge saves them into the project (asset preset folder or out_dir), names them, optionally resizes them, and logs each prompt in _bridge_images.jsonl next to them. Look at every image before using it.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to draw: subject, composition, mood, colours, what to leave out (e.g. "no text").' },
        cwd: { type: 'string', description: 'Absolute path of the project folder (must be approved). Default: the project Claude Code has open.' },
        count: { type: 'number', description: 'How many images, 1-8 (default 1).' },
        name: { type: 'string', description: 'Base name for the files, e.g. "forest-bg".' },
        style: { type: 'string', description: 'Style preset: cinematic-dark, game-concept, ui-icon, pixel-art, texture-tileable, or one from config image_styles.' },
        asset_preset: { type: 'string', description: 'Output folder/naming preset: default, unreal, unity, godot, web, or one from config.' },
        out_dir: { type: 'string', description: 'Override the output folder (relative to the project root, or absolute).' },
        target_size: { type: 'string', description: 'Resize after generation, e.g. "3000x3000" (needs Python + Pillow).' },
        fit: { type: 'string', enum: ['cover', 'contain', 'stretch'], description: 'How to resize (default cover = crop to fill).' },
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Image paths Codex should use as reference.' },
        variation_of: { type: 'string', description: 'Path of an existing image to make variations of.' },
        effort: { type: 'string', enum: S.EFFORTS },
        title: { type: 'string' },
        requested_by: { type: 'string' },
        wait_seconds: { type: 'number' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'bridge_rollback',
    description:
      'Undo a finished task by restoring the folder to the snapshot taken just before it ran (files it added are removed). Refuses if later tasks changed the same repo, unless force is true.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, force: { type: 'boolean' } }, required: ['task_id'] },
  },
  {
    name: 'bridge_limits',
    description:
      'Which agents are installed, Codex\'s remaining usage allowance (percent left, reset time), OpenCode\'s daily task limit, and whether new tasks may start. Codex tasks are refused under the configured floor (default 5%). Check this before planning a lot of work.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_selftest',
    description: 'Check the setup: Codex and OpenCode CLIs, config, approved folders, usage data, git, Python/Pillow, state folder.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_review',
    description:
      'Record your review of a finished task after you have read the diff and run the tests. "approved" requires saying how you tested it. Use bridge_followup to send fixes back for "changes_requested".',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        verdict: { type: 'string', enum: ['approved', 'changes_requested', 'rejected'] },
        tested: { type: 'string', description: 'What you ran or checked.' },
        notes: { type: 'string' },
      },
      required: ['task_id', 'verdict'],
    },
  },
  {
    name: 'bridge_templates',
    description: 'List the task templates bridge_assign accepts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bridge_usage',
    description: 'Token usage of tasks, totalled and per task, optionally since a date.',
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'string', description: 'ISO date, e.g. 2026-12-01.' }, per_task: { type: 'boolean' } },
    },
  },
  {
    name: 'bridge_cleanup',
    description:
      'Remove the git worktree of a finished worktree-isolated task (or of a whole group). Keeps its branch unless delete_branch is true. Refuses if the worktree has uncommitted changes, unless force is true.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, group: { type: 'string', description: 'Clean up every task worktree of a bridge_split/bridge_merge group, plus its integration worktree.' }, delete_branch: { type: 'boolean' }, force: { type: 'boolean' } },
    },
  },
  {
    name: 'memory_read',
    description:
      'Read shared memory notes that Claude and the agents all use. scope "global" = all projects; "project" = notes for the repo/folder given in project. Omit key to read all notes in the scope.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project', 'all'] },
        project: { type: 'string', description: 'Absolute folder path (any folder inside the repo works). Default: the project Claude Code has open.' },
        key: { type: 'string' },
      },
      required: ['scope'],
    },
  },
  {
    name: 'memory_write',
    description:
      'Save a shared memory note (Markdown). Use for lasting facts: conventions, commands, decisions, gotchas. mode "append" adds a dated bullet; "replace" overwrites the note. Notes are injected into future tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project'] },
        project: { type: 'string', description: 'Absolute folder path. Default: the project Claude Code has open.' },
        key: { type: 'string', description: 'Note name, e.g. "conventions", "build-commands".' },
        content: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append'] },
        author: { type: 'string', description: 'Who wrote it (default "claude").' },
      },
      required: ['scope', 'key', 'content'],
    },
  },
  {
    name: 'memory_delete',
    description: 'Delete one shared memory note.',
    inputSchema: {
      type: 'object',
      properties: { scope: { type: 'string', enum: ['global', 'project'] }, project: { type: 'string' }, key: { type: 'string' } },
      required: ['scope', 'key'],
    },
  },
  {
    name: 'bridge_followup',
    description:
      'Send a follow-up instruction to a finished task, continuing the same conversation with the same agent (e.g. "fix the failing test you introduced"). Creates a new task id linked to the original.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        prompt: { type: 'string' },
        effort: { type: 'string', enum: S.EFFORTS, description: effortDesc },
        wait_seconds: { type: 'number' },
      },
      required: ['task_id', 'prompt'],
    },
  },
  {
    name: 'bridge_status',
    description: 'Show one task\'s status, or list recent tasks (newest first) when task_id is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        limit: { type: 'number', description: 'How many tasks to list (default 10).' },
        active_only: { type: 'boolean', description: 'List only queued/running tasks.' },
      },
    },
  },
  {
    name: 'bridge_wait',
    description: `Wait up to timeout_seconds (default 300, max ${MAX_WAIT}) for a task to finish, then return its status. Call again if it is still running.`,
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, timeout_seconds: { type: 'number' } },
      required: ['task_id'],
    },
  },
  {
    name: 'bridge_result',
    description:
      'Get a task\'s final report, the commands it ran, files it changed, and the folder\'s git status, for review. Works on running tasks too (partial).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        include_log: { type: 'boolean', description: 'Also include the tail of the agent\'s stderr log.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'bridge_cancel',
    description: 'Cancel a queued or running task (kills the agent\'s process tree).',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
  },
];

// ---------- Claude's current project ----------
// Asked of Claude Code at call time (MCP roots/list), so when Claude moves to another project
// the agents follow. Older clients without roots: CLAUDE_PROJECT_DIR, which Claude Code sets for the
// server when it starts it.
let clientRoots = false; // client declared the roots capability
let rootsCache = null; // { roots: [...] } until Claude Code says the list changed
let nextOutId = 1;
const outgoing = new Map();

function askClient(method, params, ms = 5000) {
  const id = `cb-${nextOutId++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      outgoing.delete(id);
      reject(new Error(`${method} timed out`));
    }, ms);
    outgoing.set(id, (msg) => {
      clearTimeout(timer);
      outgoing.delete(id);
      if (msg.error) reject(new Error(msg.error.message || `${method} failed`));
      else resolve(msg.result);
    });
    send({ jsonrpc: '2.0', id, method, params: params || {} });
  });
}

function rootPath(uri) {
  try {
    if (!/^file:/i.test(uri)) return null;
    return require('url').fileURLToPath(uri);
  } catch {
    return null;
  }
}

// Returns { roots: [absolute folders, main project first], source }.
async function claudeProject() {
  if (clientRoots) {
    if (!rootsCache) {
      try {
        const r = await askClient('roots/list');
        const roots = ((r && r.roots) || []).map((x) => rootPath(x && x.uri)).filter(Boolean).map((x) => path.resolve(x));
        rootsCache = { roots, source: 'Claude Code (roots/list)' };
      } catch {
        rootsCache = null;
      }
    }
    if (rootsCache && rootsCache.roots.length) return rootsCache;
  }
  const env = process.env.CLAUDE_PROJECT_DIR;
  if (env && path.isAbsolute(env)) return { roots: [path.resolve(env)], source: 'CLAUDE_PROJECT_DIR' };
  return { roots: [], source: null };
}

// The folder to use when a tool call gives no cwd: Claude's main project folder.
async function defaultCwd(cwd) {
  if (cwd) return cwd;
  const cp = await claudeProject();
  if (!cp.roots.length) {
    throw new Error('cwd was not given and Claude Code did not report a current project. Pass cwd (an absolute folder path).');
  }
  return cp.roots[0];
}

function checkCwd(cwd) {
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('cwd must be an absolute path.');
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Folder does not exist: ${cwd}`);
  return path.resolve(cwd);
}

function tplEffort(name, cfg) {
  if (!name) return null;
  const o = cfg.templates && cfg.templates[name];
  return (o && o.effort) || (TEMPLATES[name] && TEMPLATES[name].effort) || null;
}

function checkEffort(e) {
  if (e === undefined || e === null || e === '') return 'medium';
  const v = String(e).toLowerCase().replace(/[\s_-]/g, '');
  const map = { low: 'low', medium: 'medium', med: 'medium', high: 'high', xhigh: 'xhigh', extrahigh: 'xhigh' };
  if (!map[v]) throw new Error(`effort must be one of ${S.EFFORTS.join(', ')}`);
  return map[v];
}

// Applies the user's "max_effort" cap from config.json: a higher level is lowered to it, and the
// asked-for level is kept in effort_requested so Claude can see it was lowered.
function effortFields(e, cfg) {
  const asked = checkEffort(e);
  if (!cfg || !cfg.max_effort) return { effort: asked };
  const cap = checkEffort(cfg.max_effort);
  return S.EFFORTS.indexOf(asked) > S.EFFORTS.indexOf(cap) ? { effort: cap, effort_requested: asked } : { effort: asked };
}

// Default sandbox for new tasks from config.json ("default_sandbox"); full access is never a default.
function defaultSandbox(cfg) {
  const v = cfg.default_sandbox || 'workspace-write';
  if (!['read-only', 'workspace-write'].includes(v)) throw new Error(`default_sandbox in ${S.CONFIG_FILE} must be "read-only" or "workspace-write".`);
  return v;
}

const IMAGE_STYLES = {
  'cinematic-dark':
    'Dark cinematic photoreal art: near-black navy/violet palette with one saturated accent light, a single strong subject, fine film grain, no text.',
  'game-concept': 'Painterly video-game concept art, clear silhouette, readable shapes, dramatic lighting, no text or UI.',
  'ui-icon': 'Clean flat UI icon, centred subject, simple shapes, plain transparent-looking background, no text.',
  'pixel-art': 'Crisp pixel art with a limited palette, no anti-aliasing blur, no text.',
  'texture-tileable': 'Seamless tileable texture, even lighting, no visible seams, no perspective, no text.',
};

// Where generated images go and how they are named, per kind of project. Paths are relative to
// the project root. Naming tokens: {name} kebab-case, {Name} PascalCase, {name_snake}, {nn} 01.., {id} task id tail.
// Add your own under "asset_presets" in config.json, and pick one per folder with "asset_preset".
const ASSET_PRESETS = {
  default: { images_dir: 'assets/bridge-images', naming: '{name}-{nn}-{id}' },
  unreal: { images_dir: 'Content/Generated/Textures', naming: 'T_{Name}_{nn}' },
  unity: { images_dir: 'Assets/Art/Generated', naming: '{Name}_{nn}' },
  godot: { images_dir: 'assets/generated', naming: '{name_snake}_{nn}' },
  web: { images_dir: 'public/images/generated', naming: '{name}-{nn}' },
};

// Refuses when the agent's usage is under the floor (Codex only: it alone reports what is left);
// otherwise returns any warning to pass on.
function usageGate(cfg, agent) {
  if (!agent.allowance) return null;
  const g = L.guard(cfg);
  if (!g.allowed) throw new Error(g.message);
  return [g.warning, g.stale].filter(Boolean).join(' ') || null;
}

// An agent without an OS sandbox needs the user's own go-ahead for the folder, and has no
// "full access" mode to ask for.
function unsandboxedGate(agent, rule, cwd, sandbox) {
  if (agent.sandboxed) return;
  if (!rule || rule[agent.name] !== true) {
    throw new Error(
      `${agent.label} has no sandbox, so the user must approve it once for this project: ${cwd}\n` +
        `Ask them to run, in PowerShell from the Grayt Bridge folder: .\\folders.ps1 ${agent.name} "${cwd}" on (or set "${agent.name}": true on the folder in ${S.CONFIG_FILE}). Do not run that command yourself.`
    );
  }
  if (sandbox === 'danger-full-access') throw new Error(`${agent.label} has no "danger-full-access" mode. Use workspace-write or read-only.`);
  const plugins = sandbox === 'read-only' && agent.projectPlugins(cwd);
  if (plugins) {
    throw new Error(
      `This project has its own ${agent.label} plugins (${plugins}). ${agent.label} would run them, so a read-only task could still change things. ` +
        'Use Codex for this one, review it yourself, or ask the user about an editing task on a separate branch.'
    );
  }
}

// Checks shared by every task-starting tool: folder approved, agent chosen, sandbox allowed, usage above floor.
// cwdIn defaults to Claude's current project. Folders are approved by the user's allowed_folders
// list, or by being inside the project Claude Code has open (unless follow_claude_project is false).
async function prepare(a, cwdIn, sandbox) {
  const cwd = checkCwd(await defaultCwd(cwdIn));
  if (!S.SANDBOXES.includes(sandbox)) throw new Error(`sandbox must be one of ${S.SANDBOXES.join(', ')}`);
  const cfg = S.loadConfig();
  const project = await claudeProject();
  const rule = S.folderRule(cwd, project.roots);
  if (!rule) {
    const follow = cfg.follow_claude_project === false ? ' (following Claude\'s project is turned off)' : project.roots.length ? '' : ' (Claude Code reported no current project)';
    throw new Error(
      `Folder not approved: ${cwd}\nApproved folders: ${cfg.allowed_folders.map((f) => f.path).join(', ') || '(none)'}\n` +
        `Claude's current project: ${project.roots.join(', ') || '(none)'}${follow}\n` +
        `Ask the user to approve it themselves by running, in PowerShell from the Grayt Bridge folder: .\\folders.ps1 add "${cwd}" (or edit "allowed_folders" in ${S.CONFIG_FILE}). Do not run that command yourself.`
    );
  }
  if (sandbox === 'danger-full-access' && !rule.allow_full_access) {
    throw new Error(`sandbox "danger-full-access" is not allowed for ${rule.path} (set allow_full_access in ${S.CONFIG_FILE}).`);
  }
  const agent = A.pick(a.agent, cfg);
  unsandboxedGate(agent, rule, cwd, sandbox);
  const model = A.modelFor(agent, a.model, cfg);
  const gate = usageGate(cfg, agent);
  return { cwd, cfg, rule, sandbox, gate, agent, model, roots: project.roots };
}

function baseTask(a, p, extra) {
  return {
    id: S.newId(),
    title: a.title || String(a.prompt).trim().split('\n')[0].slice(0, 80),
    status: 'queued',
    cwd: p.cwd,
    approved_cwd: p.cwd, // cwd moves into the worktree when there is one
    agent: p.agent.name,
    model: p.model,
    sandbox: p.sandbox,
    requested_by: a.requested_by || null,
    memory_project: M.projectRoot(p.cwd),
    network: !!p.rule.network,
    protected_paths: [...(p.cfg.protected_paths || []), ...(p.rule.protected_paths || [])],
    created_at: S.now(),
    ...extra,
  };
}

function memoryFor(a, p) {
  const inject = a.include_memory !== undefined ? a.include_memory : !(p.cfg.memory && p.cfg.memory.inject === false);
  return inject ? M.promptBlock(p.cwd, p.cfg.memory && p.cfg.memory.max_chars) : '';
}

async function finishCall(id, waitSeconds, warning) {
  const t = waitSeconds ? await waitFor(id, waitSeconds) : mustTask(id);
  const out = { task: brief(t), note: hint(t) };
  // A finished task has refreshed the usage snapshot, so re-check instead of passing on a stale note.
  if (warning && A.get(t.agent).allowance && !['queued', 'running'].includes(t.status)) {
    const g = L.guard(S.loadConfig());
    warning = g.warning || null;
  }
  if (warning) out.usage_warning = warning;
  return out;
}

// Glob (*, **, ?) to RegExp, matched against forward-slash paths relative to the project root.
function globRe(g) {
  const s = String(g).replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*' && s[i + 1] === '*') {
      re += '.*';
      i++;
      if (s[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(/.*)?$`, 'i');
}

function changedFiles(t) {
  try {
    const root = git(t.cwd, ['rev-parse', '--show-toplevel']);
    const base = t.base_commit || t.snapshot;
    const out = base ? git(root, ['diff', '--name-only', base]) : '';
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard']);
    return [...new Set([...out.split('\n'), ...untracked.split('\n')].filter(Boolean))];
  } catch {
    return null;
  }
}

function protectedViolations(t) {
  if (!t.protected_paths || !t.protected_paths.length) return [];
  const files = changedFiles(t) || [];
  const res = t.protected_paths.map(globRe);
  return files.filter((f) => res.some((r) => r.test(f)));
}

// ---------- check command, estimates, approval gate ----------

function checkFor(a, p) {
  if (a.check === false) return {};
  const cmd = a.check_command || (p.rule && p.rule.check_command) || p.cfg.check_command || null;
  if (!cmd) return {};
  return { check_command: String(cmd), check_retries: Math.max(0, Math.min(3, Number(p.cfg.check_retries ?? 1))) };
}

// Rough built-in guesses used until this PC has a few finished tasks of the same effort.
const GUESS = {
  low: { seconds: 180, tokens: 80000, usage_percent: 0.3 },
  medium: { seconds: 480, tokens: 250000, usage_percent: 1 },
  high: { seconds: 900, tokens: 500000, usage_percent: 2 },
  xhigh: { seconds: 1800, tokens: 1000000, usage_percent: 4 },
};

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function estimate({ effort, template, kind, agent }) {
  agent = agent || 'codex';
  effort = checkEffort(effort);
  kind = kind || 'code';
  const done = S.listTasks().filter(
    (t) => t.status === 'succeeded' && t.started_at && t.finished_at && t.effort === effort && (t.kind || 'code') === kind && (t.agent || 'codex') === agent
  );
  let pool = done;
  const sameTpl = template ? done.filter((t) => t.template === template) : [];
  if (sameTpl.length >= 3) pool = sameTpl;
  const secs = pool.map((t) => (Date.parse(t.finished_at) - Date.parse(t.started_at)) / 1000).filter((x) => x > 0);
  const toks = pool.map((t) => (t.usage ? (t.usage.input_tokens || 0) + (t.usage.output_tokens || 0) : 0)).filter((x) => x > 0);
  const pct = pool
    .filter((t) => typeof t.usage_percent_before === 'number' && typeof t.usage_percent_after === 'number')
    .map((t) => Math.max(0, t.usage_percent_before - t.usage_percent_after));
  const g = GUESS[effort];
  const enough = secs.length >= 3;
  return {
    agent,
    effort,
    template: template || null,
    kind,
    minutes: Math.round(((enough ? median(secs) : g.seconds) / 60) * 10) / 10,
    tokens: Math.round(toks.length >= 3 ? median(toks) : g.tokens),
    // Only Codex reports a share of an allowance; other agents have a daily task limit instead.
    usage_percent: A.get(agent).allowance ? Math.round((pct.length >= 3 ? median(pct) : g.usage_percent) * 10) / 10 : 0,
    basis: enough ? `median of ${pool.length} past ${effort} ${A.get(agent).label} tasks on this PC` : `built-in guess (fewer than 3 past ${effort} ${A.get(agent).label} tasks)`,
  };
}

function gateSettings(cfg) {
  return { enabled: true, efforts: ['xhigh'], max_minutes: 45, max_usage_percent: 10, ...(cfg.approval_gate || {}) };
}

// Totals a list of estimates (tasks run max_parallel at a time) and lists why the user must OK it.
function gateCheck(cfg, ests) {
  const g = gateSettings(cfg);
  const par = Math.min(S.maxParallel(), ests.length) || 1;
  const total = {
    tasks: ests.length,
    minutes: Math.round((ests.reduce((s, e) => s + e.minutes, 0) / par) * 10) / 10,
    tokens: ests.reduce((s, e) => s + e.tokens, 0),
    usage_percent: Math.round(ests.reduce((s, e) => s + e.usage_percent, 0) * 10) / 10,
  };
  const reasons = [];
  if (g.enabled !== false) {
    const hot = [...new Set(ests.map((e) => e.effort).filter((e) => (g.efforts || []).includes(e)))];
    if (hot.length) reasons.push(`effort ${hot.join(', ')} needs approval`);
    if (total.minutes > g.max_minutes) reasons.push(`about ${total.minutes} min is over ${g.max_minutes} min`);
    if (total.usage_percent > g.max_usage_percent) reasons.push(`about ${total.usage_percent}% of Codex usage is over ${g.max_usage_percent}%`);
  }
  return { total, reasons, gate: g };
}

function approvalGate(cfg, ests, a) {
  const { total, reasons } = gateCheck(cfg, ests);
  if (reasons.length && a.user_approved !== true) {
    throw new Error(
      `This needs the user's OK first (${reasons.join('; ')}). Estimate: ${total.tasks} task(s), ~${total.minutes} min, ~${total.tokens} tokens${total.usage_percent ? `, ~${total.usage_percent}% of Codex usage` : ''}. ` +
        'Ask the user, and call again with user_approved: true only after they say yes.'
    );
  }
  return total;
}

// ---------- groups (bridge_split / bridge_merge) ----------

const GROUPS = path.join(S.HOME, 'groups');

function groupFile(id) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(id))) throw new Error(`Bad group id: ${id}`);
  return path.join(GROUPS, `${id}.json`);
}

function readGroup(id) {
  const f = groupFile(id);
  if (!fs.existsSync(f)) throw new Error(`No group ${id}.`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

function writeGroup(g) {
  fs.mkdirSync(GROUPS, { recursive: true });
  fs.writeFileSync(groupFile(g.id), JSON.stringify(g, null, 2));
  return g;
}

function gitRun(cwd, args, opts = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout || 60000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.env || {}) },
  }).trim();
}

function runShell(cmd, cwd, minutes) {
  try {
    const out = execFileSync(cmd, { cwd, shell: true, encoding: 'utf8', windowsHide: true, timeout: minutes * 60000, maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return { command: cmd, passed: true, exit_code: 0, output_tail: out.trimEnd().split('\n').slice(-40).join('\n') };
  } catch (e) {
    const out = `${e.stdout || ''}${e.stderr || ''}` || e.message;
    return { command: cmd, passed: false, exit_code: typeof e.status === 'number' ? e.status : -1, output_tail: String(out).trimEnd().split('\n').slice(-60).join('\n') };
  }
}

function codexUsage() {
  const u = L.read();
  return u.known ? `${u.remaining_percent}% remaining, resets ${u.resets_at}` : 'unknown';
}

function openCodeToday(cfg) {
  const d = A.daily(cfg);
  return `${d.used} of ${d.limit} tasks used today (local Ollama models don't count)`;
}

const handlers = {
  async bridge_assign(a) {
    if (!a.prompt || !String(a.prompt).trim()) throw new Error('prompt is required.');
    const tpl = a.template ? TEMPLATES[a.template] : null;
    if (a.template && !tpl) throw new Error(`Unknown template ${a.template}. Use bridge_templates.`);
    const p = await prepare(a, a.cwd, a.dry_run ? 'read-only' : a.sandbox || (tpl && tpl.sandbox) || defaultSandbox(S.loadConfig()));
    const task = baseTask(a, p, {
      ...effortFields(a.effort || tplEffort(a.template, p.cfg) || p.cfg.default_effort, p.cfg),
      template: a.template || null,
      dry_run: !!a.dry_run,
      ...checkFor(a, p),
    });
    if (!a.dry_run) approvalGate(p.cfg, [estimate({ effort: task.effort, template: task.template, agent: task.agent })], a);
    // Without a sandbox, edits only ever happen on a separate branch.
    const mustIsolate = !p.agent.sandboxed && p.sandbox !== 'read-only';
    if (mustIsolate && a.isolation === 'none') throw new Error(`${p.agent.label} has no sandbox, so it edits only in a separate worktree. Leave isolation out, or use "worktree".`);
    if (mustIsolate && !canWorktree(p.cwd)) throw new Error(`${p.agent.label} edits only on a separate branch, so this folder must be a git repository with at least one commit: ${p.cwd}`);
    let isolation = mustIsolate ? 'worktree' : a.isolation || p.cfg.default_isolation || 'none';
    if (!['none', 'worktree'].includes(isolation)) throw new Error('isolation must be "none" or "worktree" (check default_isolation in config.json).');
    // A worktree default from config.json falls back to working in place where there is no git repo to branch from.
    if (isolation === 'worktree' && !a.isolation && !canWorktree(p.cwd)) isolation = 'none';
    A.takeDaily(p.agent, p.model, p.cfg);
    if (isolation === 'worktree' && !a.dry_run) {
      try {
        Object.assign(task, makeWorktree(task, p.cwd));
      } catch (e) {
        A.takeDaily(p.agent, p.model, p.cfg, -1); // nothing ran: give the slot back
        throw e;
      }
    }
    if (p.cfg.review_required !== false && !a.dry_run) task.review = 'pending';
    launch(task, preamble(task, { template: a.template, memoryText: memoryFor(a, p) }) + a.prompt);
    return finishCall(task.id, a.wait_seconds, p.gate);
  },

  async bridge_image(a) {
    if (!a.prompt || !String(a.prompt).trim()) throw new Error('prompt is required.');
    // Only Codex can make images, whatever the default agent is.
    if (a.agent && !A.get(a.agent).images) throw new Error(`${A.get(a.agent).label} can't generate images; this needs Codex.`);
    const p = await prepare({ ...a, agent: 'codex' }, a.cwd, 'read-only');
    const presets = { ...ASSET_PRESETS, ...(p.cfg.asset_presets || {}) };
    const presetName = a.asset_preset || p.rule.asset_preset || p.cfg.default_asset_preset || 'default';
    const preset = presets[presetName];
    if (!preset) throw new Error(`Unknown asset_preset ${presetName}. Presets: ${Object.keys(presets).join(', ')}`);
    const outDir = path.resolve(M.projectRoot(p.cwd), a.out_dir || preset.images_dir);
    if (!S.folderRule(outDir, p.roots)) throw new Error(`out_dir is not inside an approved folder: ${outDir}`);
    const count = Math.min(Math.max(parseInt(a.count || 1, 10) || 1, 1), 8);
    const styles = { ...IMAGE_STYLES, ...(p.cfg.image_styles || {}) };
    if (a.style && !styles[a.style]) throw new Error(`Unknown style ${a.style}. Styles: ${Object.keys(styles).join(', ')}`);
    const refs = [...(a.reference_images || []), ...(a.variation_of ? [a.variation_of] : [])].map((r) => {
      const abs = path.resolve(r);
      if (!fs.existsSync(abs)) throw new Error(`Reference image not found: ${abs}`);
      return abs;
    });
    const name = String(a.name || a.prompt).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'image';
    const task = baseTask(a, p, {
      kind: 'image',
      title: a.title || `Image: ${String(a.prompt).slice(0, 70)}`,
      ...effortFields(a.effort || p.cfg.image_effort || 'low', p.cfg),
      attach_images: refs,
      image: { prompt: a.prompt, count, out_dir: outDir, name, pattern: preset.naming, preset: presetName, style: a.style || null, target_size: a.target_size || null, fit: a.fit || 'cover' },
    });
    if (p.cfg.review_required !== false) task.review = 'pending';
    const brief = [
      'You are a coding agent, generating images for a Claude project through Grayt Bridge.',
      `Use your built-in image generation tool to create exactly ${count} image${count > 1 ? 's' : ''}.`,
      'Do not write code or scripts to draw images, and do not edit any files: Grayt Bridge collects the generated images itself.',
      a.variation_of ? 'The attached image is the original: make variations of it that keep its subject and composition unless the brief says otherwise.' : '',
      refs.length && !a.variation_of ? 'Use the attached image(s) as visual reference.' : '',
      a.target_size ? `They will be resized to ${a.target_size}; compose with that aspect ratio in mind.` : '',
      'When done, list each image with a one-line description of how it meets the brief.',
      '',
      memoryFor(a, p),
      a.style ? `--- STYLE: ${a.style} ---\n${styles[a.style]}\n` : '',
      '--- IMAGE BRIEF ---',
      a.prompt,
    ].filter((l) => l !== '').join('\n');
    launch(task, brief);
    return finishCall(task.id, a.wait_seconds, p.gate);
  },

  async bridge_followup(a) {
    const parent = mustTask(a.task_id);
    if (!S.FINAL.includes(parent.status)) throw new Error(`Task ${parent.id} is still ${parent.status}; wait for it first.`);
    if (!parent.session_id) throw new Error(`Task ${parent.id} has no session to continue (it may have failed to start).`);
    const fcfg = S.loadConfig();
    const agent = A.get(parent.agent);
    if (!agent.resolve()) throw new Error(`${agent.label} is not installed on this PC any more.`);
    if (!fs.existsSync(parent.cwd)) throw new Error(`The folder task ${parent.id} worked in is gone (cleaned up?): ${parent.cwd}. Start a new task instead.`);
    // The approval may have been withdrawn since the first task.
    const home = parent.repo || parent.cwd;
    unsandboxedGate(agent, S.folderRule(parent.approved_cwd || home, []), parent.approved_cwd || home, parent.sandbox);
    const gate = usageGate(fcfg, agent);
    A.takeDaily(agent, parent.model, fcfg);
    const inherit = ['agent', 'approved_cwd', 'cwd', 'model', 'sandbox', 'requested_by', 'memory_project', 'network', 'branch', 'worktree', 'base_commit', 'repo', 'protected_paths', 'kind', 'image', 'check_command', 'check_retries', 'group'];
    const task = {
      id: S.newId(),
      title: `Follow-up: ${String(a.prompt).trim().split('\n')[0].slice(0, 70)}`,
      status: 'queued',
      ...effortFields(a.effort || parent.effort_requested || parent.effort, fcfg),
      parent_task: parent.id,
      resume_session: parent.session_id,
      attach_images: (a.reference_images || []).map((r) => path.resolve(r)),
      created_at: S.now(),
    };
    for (const k of inherit) if (parent[k] !== undefined) task[k] = parent[k];
    if (parent.review) task.review = 'pending';
    launch(task, a.prompt);
    return finishCall(task.id, a.wait_seconds, gate);
  },

  async bridge_status(a) {
    if (a.task_id) return { task: brief(mustTask(a.task_id)) };
    let list = S.listTasks().map(S.reconcile);
    if (a.active_only) list = list.filter((t) => !S.FINAL.includes(t.status));
    return {
      max_parallel: S.maxParallel(),
      agent_usage: codexUsage(),
      tasks: list.slice(0, a.limit || 10).map(brief),
    };
  },

  async bridge_wait(a) {
    const t = await waitFor(a.task_id, a.timeout_seconds || 300);
    return { task: brief(t), note: hint(t) };
  },

  async bridge_result(a) {
    const t = mustTask(a.task_id);
    const dir = S.taskDir(t.id);
    const out = {
      task: brief(t),
      final_report: readIf(path.join(dir, 'result.md')) || '(no final report yet)',
      ...activity(t.id),
      git: gitStatus(t),
      usage: t.usage || null,
      log_dir: dir,
      reminder:
        t.kind === 'image'
          ? 'Look at each image (Read the file) and check it against the brief before using it.'
          : 'Review the diff and run the tests yourself before telling anyone this work is done.',
    };
    if (t.commit) out.commit = t.commit;
    if (t.commit_error) out.commit_error = t.commit_error;
    if (t.snapshot) out.rollback = `Snapshot ${t.snapshot.slice(0, 10)} taken before the task; bridge_rollback restores it.`;
    else if (t.snapshot_note) out.rollback = t.snapshot_note;
    if (t.kind === 'image') {
      out.images = t.images || [];
      out.image_index = t.image_index || null;
    }
    const bad = protectedViolations(t);
    if (bad.length) out.PROTECTED_PATHS_CHANGED = bad;
    if (t.check) out.check = t.check;
    if (t.check_failed) out.CHECK_FAILED = `The check command still fails after ${t.check.attempts} run(s); see check.output_tail and ${path.join(dir, 'check.log')}.`;
    if (fs.existsSync(path.join(dir, 'result.attempt1.md'))) out.first_attempt_report = readIf(path.join(dir, 'result.attempt1.md'), 8000);
    if (a.include_log) out.stderr_tail = tail(path.join(dir, 'stderr.log'), 60);
    return out;
  },

  async bridge_cancel(a) {
    const t = mustTask(a.task_id);
    if (S.FINAL.includes(t.status)) return { task: brief(t), note: 'Task already finished.' };
    fs.writeFileSync(path.join(S.taskDir(t.id), 'cancel.flag'), S.now());
    killTree(t.agent_pid);
    if (!S.isAlive(t.runner_pid)) S.updateTask(t.id, { status: 'cancelled', finished_at: S.now() });
    const after = await waitFor(t.id, 10);
    return { task: brief(after) };
  },

  async bridge_rollback(a) {
    const t = mustTask(a.task_id);
    if (!S.FINAL.includes(t.status)) throw new Error(`Task is still ${t.status}; cancel it first.`);
    if (t.worktree) {
      return { note: `This task ran in worktree ${t.worktree} on branch ${t.branch}; your checkout was never touched. Use bridge_cleanup with delete_branch=true to discard it.` };
    }
    if (!t.snapshot) throw new Error(t.snapshot_note || 'No snapshot was taken for this task.');
    const root = t.snapshot_repo;
    const later = S.listTasks().filter((x) => x.snapshot_repo === root && x.created_at > t.created_at && x.status !== 'cancelled');
    if (later.length && !a.force) {
      throw new Error(`Later tasks also changed this repo (${later.map((x) => x.id).join(', ')}); rolling back would undo them too. Pass force=true to proceed.`);
    }
    const inSnap = new Set(git(root, ['ls-tree', '-r', '--name-only', t.snapshot]).split('\n').filter(Boolean));
    const nowUntracked = git(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
    const removed = [];
    for (const f of nowUntracked) {
      if (inSnap.has(f)) continue;
      fs.rmSync(path.join(root, f), { force: true });
      removed.push(f);
    }
    // Tracked files that are not in the snapshot were added by the task and committed or staged.
    const tracked = git(root, ['ls-files']).split('\n').filter(Boolean);
    for (const f of tracked) {
      if (inSnap.has(f)) continue;
      fs.rmSync(path.join(root, f), { force: true });
      removed.push(f);
    }
    execFileSync('git', ['-C', root, 'restore', `--source=${t.snapshot}`, '--worktree', '--', '.'], { windowsHide: true, stdio: 'ignore' });
    S.updateTask(t.id, { rolled_back_at: S.now() });
    M.write('project', t.memory_project || t.cwd, 'task-log', `${t.id} rolled back`, 'append', 'claude');
    return { restored_to: t.snapshot, removed_new_files: removed, git_status: git(root, ['status', '--short']) || '(clean)' };
  },

  async bridge_limits() {
    const cfg = S.loadConfig();
    const have = A.installed();
    const agents = { installed: have, default_agent: cfg.default_agent || null };
    let opencode = null;
    if (have.includes('opencode')) {
      const oc = A.get('opencode');
      const model = A.modelFor(oc, null, cfg);
      const d = A.daily(cfg);
      opencode = { can_start_tasks: d.left > 0 || A.isFree(oc, model), ...d, model };
    }
    if (!have.includes('codex') && opencode) return { ...agents, can_start_tasks: opencode.can_start_tasks, max_effort: cfg.max_effort || null, opencode };
    const g = L.guard(cfg);
    return {
      ...agents,
      // For the default agent; each agent's own answer is beside it.
      can_start_tasks: cfg.default_agent === 'opencode' && opencode ? opencode.can_start_tasks : g.allowed,
      ...(opencode ? { opencode, codex_can_start_tasks: g.allowed, figures_below: 'Codex' } : {}),
      floor_percent: cfg.usage_floor_percent ?? 5,
      warn_percent: cfg.usage_warn_percent ?? 15,
      max_effort: cfg.max_effort || null,
      message: g.message || g.warning || null,
      stale: g.stale || null,
      ...g.usage,
    };
  },

  async bridge_selftest() {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok, detail });
    const have = A.installed();
    for (const agent of Object.values(A.ALL)) {
      const name = `${agent.label} CLI`;
      if (!have.includes(agent.name)) {
        // Either one is enough.
        add(name, have.length > 0, `Not installed${have.length ? ' (optional)' : ''}. To add it: ${agent.install}`);
        continue;
      }
      const prog = agent.resolve();
      try {
        const v = execFileSync(prog.cmd, [...prog.pre, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 30000, shell: !!prog.shell }).trim();
        add(name, true, `${v} (${prog.pre[0] || prog.cmd})`);
      } catch (e) {
        add(name, false, `The ${agent.label} CLI is not runnable: ${e.message.split('\n')[0]}`);
      }
    }
    let cfg;
    try {
      cfg = S.loadConfig();
      add('config', fs.existsSync(S.CONFIG_FILE), fs.existsSync(S.CONFIG_FILE) ? S.CONFIG_FILE : `Missing ${S.CONFIG_FILE}; copy config.example.json there.`);
    } catch (e) {
      add('config', false, e.message);
      cfg = { allowed_folders: [] };
    }
    const missing = cfg.allowed_folders.filter((f) => !fs.existsSync(f.path)).map((f) => f.path);
    const follow = cfg.follow_claude_project !== false;
    add(
      'approved folders',
      (cfg.allowed_folders.length > 0 || follow) && !missing.length,
      cfg.allowed_folders.length
        ? missing.length
          ? `Missing: ${missing.join(', ')}`
          : cfg.allowed_folders.map((f) => f.path).join(', ')
        : follow
          ? 'None listed: agents work in the project Claude Code has open.'
          : 'None, and following Claude\'s project is off: no task can run until you add one.'
    );
    const cp = await claudeProject();
    const usable = cp.roots.filter((r) => !S.tooBroad(r));
    add(
      "Claude's current project",
      !follow || !cp.roots.length || usable.length > 0,
      !follow
        ? 'Not followed (follow_claude_project is false in config): only allowed_folders are approved.'
        : cp.roots.length
          ? `${cp.roots.join(', ')} (from ${cp.source})${usable.length < cp.roots.length ? '. A drive root or your home folder is never approved this way: open a project folder in Claude Code, or list it in allowed_folders.' : ''}`
          : 'Not reported (fine when the self-test runs outside Claude Code). Tasks then need cwd inside allowed_folders.'
    );
    if (have.length) {
      try {
        add('default agent', true, A.pick(null, cfg).label);
      } catch (e) {
        add('default agent', false, e.message);
      }
    }
    if (have.includes('codex')) {
      const u = L.read();
      add('usage readable', u.known, u.known ? `${u.remaining_percent}% remaining, as of ${u.as_of}` : u.note);
    }
    if (have.includes('opencode')) {
      try {
        const ok = cfg.allowed_folders.filter((f) => f.opencode === true).map((f) => f.path);
        add('OpenCode', true, `${openCodeToday(cfg)}. Approved for: ${ok.join(', ') || 'no project yet (.\\folders.ps1 opencode "<folder>" on)'}`);
      } catch (e) {
        add('OpenCode', false, e.message);
      }
    }
    try {
      execFileSync('git', ['--version'], { windowsHide: true, stdio: 'ignore' });
      add('git', true, 'found');
    } catch {
      add('git', false, 'git not on PATH: worktree isolation and rollback are unavailable.');
    }
    try {
      execFileSync(cfg.python || 'python', [path.join(__dirname, 'imgtool.py'), '--check'], { windowsHide: true, stdio: 'ignore', timeout: 20000 });
      add('python + Pillow', true, 'image resizing available');
    } catch {
      add('python + Pillow', false, 'Image resizing (target_size) unavailable; everything else works.');
    }
    try {
      S.ensureDirs();
      const probe = path.join(S.HOME, '.probe');
      fs.writeFileSync(probe, 'x');
      fs.unlinkSync(probe);
      add('state folder writable', true, S.HOME);
    } catch (e) {
      add('state folder writable', false, e.message);
    }
    return { ok: checks.every((c) => c.ok || ['python + Pillow'].includes(c.name)), checks };
  },

  async bridge_review(a) {
    const t = mustTask(a.task_id);
    if (!S.FINAL.includes(t.status)) throw new Error(`Task is still ${t.status}.`);
    if (!['approved', 'changes_requested', 'rejected'].includes(a.verdict)) {
      throw new Error('verdict must be approved, changes_requested or rejected.');
    }
    if (a.verdict === 'approved' && !String(a.tested || '').trim()) {
      throw new Error('Say how you tested it (tested) before approving.');
    }
    const u = S.updateTask(t.id, { review: a.verdict, review_notes: a.notes || null, review_tested: a.tested || null, reviewed_at: S.now() });
    M.write('project', t.memory_project || t.cwd, 'task-log', `${t.id} reviewed: ${a.verdict}${a.notes ? ` - ${a.notes}` : ''}`, 'append', 'claude');
    return { task: brief(u) };
  },

  async bridge_templates() {
    return Object.fromEntries(Object.entries(TEMPLATES).map(([k, v]) => [k, { description: v.description, effort: v.effort, sandbox: v.sandbox }]));
  },

  async bridge_usage(a) {
    let list = S.listTasks();
    if (a.since) list = list.filter((t) => t.created_at >= a.since);
    const sum = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
    const byEffort = {};
    const byAgent = {};
    for (const t of list) {
      const u = t.usage || {};
      for (const k of Object.keys(sum)) sum[k] += u[k] || 0;
      byEffort[t.effort] = (byEffort[t.effort] || 0) + 1;
      byAgent[t.agent || 'codex'] = (byAgent[t.agent || 'codex'] || 0) + 1;
    }
    const out = {
      tasks: list.length,
      by_status: list.reduce((m, t) => ((m[t.status] = (m[t.status] || 0) + 1), m), {}),
      by_agent: byAgent,
      by_effort: byEffort,
      ...sum,
      total_tokens: sum.input_tokens + sum.output_tokens,
    };
    if (a.per_task) out.per_task = list.map((t) => ({ id: t.id, title: t.title, status: t.status, agent: t.agent || 'codex', effort: t.effort, usage: t.usage || null }));
    return out;
  },

  async bridge_cleanup(a) {
    if (a.group) {
      const g = readGroup(a.group);
      const out = { tasks: [] };
      for (const id of g.tasks) {
        const t = S.readTask(id);
        if (!t || !t.worktree || t.worktree_removed) continue;
        try {
          out.tasks.push({ id, ...(await handlers.bridge_cleanup({ task_id: id, delete_branch: a.delete_branch, force: a.force })) });
        } catch (e) {
          out.tasks.push({ id, error: e.message });
        }
      }
      if (g.merge && fs.existsSync(g.merge.worktree)) {
        gitRun(g.repo, ['worktree', 'remove', ...(a.force ? ['--force'] : []), g.merge.worktree]);
        out.merge_worktree = `removed ${g.merge.worktree}`;
      }
      if (g.merge && a.delete_branch) {
        try {
          gitRun(g.repo, ['branch', '-D', g.merge.branch]);
          out.merge_branch = `deleted ${g.merge.branch}`;
        } catch {}
        writeGroup({ ...g, merge: null, previous_merge: g.merge });
      }
      return out;
    }
    const t = mustTask(a.task_id);
    if (!t.worktree) throw new Error('This task did not use a worktree.');
    if (!S.FINAL.includes(t.status)) throw new Error(`Task is still ${t.status}.`);
    if (fs.existsSync(t.worktree)) {
      const dirty = git(t.worktree, ['status', '--porcelain']);
      if (dirty && !a.force) throw new Error(`Worktree has uncommitted changes; review them or pass force=true:\n${dirty}`);
      execFileSync('git', ['-C', t.repo, 'worktree', 'remove', ...(a.force ? ['--force'] : []), t.worktree], { windowsHide: true, stdio: 'ignore' });
    }
    let branch = `kept ${t.branch}`;
    if (a.delete_branch) {
      execFileSync('git', ['-C', t.repo, 'branch', '-D', t.branch], { windowsHide: true, stdio: 'ignore' });
      branch = `deleted ${t.branch}`;
    }
    S.updateTask(t.id, { worktree_removed: true });
    return { removed: t.worktree, branch };
  },

  async bridge_split(a) {
    const subs = Array.isArray(a.subtasks) ? a.subtasks : [];
    if (subs.length < 2 || subs.length > 8) throw new Error('subtasks must list 2 to 8 parts.');
    for (const st of subs) {
      if (!st || !String(st.prompt || '').trim() || !String(st.title || '').trim()) throw new Error('Each subtask needs a title and a prompt.');
      if (st.template && !TEMPLATES[st.template]) throw new Error(`Unknown template ${st.template}.`);
    }
    const p = await prepare(a, a.cwd, 'workspace-write');
    const plans = subs.map((st) => ({ ...st, ...effortFields(st.effort || a.effort || tplEffort(st.template, p.cfg) || p.cfg.default_effort, p.cfg) }));
    const total = approvalGate(p.cfg, plans.map((st) => estimate({ effort: st.effort, template: st.template, agent: p.agent.name })), a);
    if (!canWorktree(p.cwd)) throw new Error('bridge_split needs a git repository with at least one commit.');
    A.takeDaily(p.agent, p.model, p.cfg, plans.length);
    const gid = `g${S.newId().slice(1)}`;
    const titles = plans.map((st, i) => `${i + 1}. ${st.title}`).join('\n');
    const memoryText = memoryFor(a, p);
    const ids = [];
    let base = null;
    let repo = null;
    for (const [i, st] of plans.entries()) {
      const task = baseTask({ ...a, title: st.title, prompt: st.prompt }, p, {
        effort: st.effort,
        ...(st.effort_requested ? { effort_requested: st.effort_requested } : {}),
        template: st.template || null,
        group: gid,
        group_note:
          `This is part ${i + 1} of ${plans.length} of one plan, split so the parts run in parallel on separate branches that are merged afterwards. ` +
          `The parts are:\n${titles}\nDo only your part (${i + 1}). Avoid editing files another part obviously owns, so the branches merge cleanly.`,
        ...checkFor(a, p),
      });
      Object.assign(task, makeWorktree(task, p.cwd));
      // Every part starts from the same commit as the first, even if HEAD moves meanwhile.
      if (!base) ({ base_commit: base, repo } = task);
      else if (task.base_commit !== base) {
        gitRun(task.worktree, ['reset', '-q', '--hard', base]);
        task.base_commit = base;
      }
      if (p.cfg.review_required !== false) task.review = 'pending';
      const shared = a.shared_context ? `--- SHARED CONTEXT ---\n${a.shared_context}\n\n` : '';
      launch(task, preamble(task, { template: task.template, memoryText }) + shared + st.prompt);
      ids.push(task.id);
    }
    writeGroup({ id: gid, title: a.title || `Split: ${plans[0].title}`, cwd: p.cwd, repo, base_commit: base, tasks: ids, created_at: S.now(), requested_by: a.requested_by || null });
    const out = {
      group: gid,
      estimate: total,
      tasks: ids.map((id) => brief(mustTask(id))),
      note: 'Running in parallel (up to max_parallel at once). Wait for each with bridge_wait, review each with bridge_result/bridge_review, then call bridge_merge with this group.',
    };
    if (p.gate) out.usage_warning = p.gate;
    return out;
  },

  async bridge_merge(a) {
    let ids = a.task_ids;
    let g = null;
    if (a.group) {
      g = readGroup(a.group);
      ids = g.tasks;
    }
    if (!Array.isArray(ids) || !ids.length) throw new Error('Give group or task_ids.');
    const tasks = ids.map(mustTask);
    const busy = tasks.filter((t) => !S.FINAL.includes(t.status));
    if (busy.length) throw new Error(`Still running: ${busy.map((t) => t.id).join(', ')}. Wait for them first.`);
    const notWt = tasks.filter((t) => !t.branch);
    if (notWt.length) throw new Error(`Not worktree tasks (no branch): ${notWt.map((t) => t.id).join(', ')}.`);
    const repo = tasks[0].repo;
    if (tasks.some((t) => path.resolve(t.repo).toLowerCase() !== path.resolve(repo).toLowerCase())) throw new Error('All tasks must be in the same repository.');
    const mid = g ? g.id : `m${S.newId().slice(1)}`;
    const branch = `bridge/merge-${mid}`;
    try {
      gitRun(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      throw new Error(`Branch ${branch} already exists. Review it, or remove it (bridge_cleanup with group and delete_branch) before merging again.`);
    } catch (e) {
      if (/already exists/.test(e.message)) throw e;
    }
    const bases = [...new Set(tasks.map((t) => t.base_commit))];
    const base = bases.length === 1 ? bases[0] : gitRun(repo, ['rev-parse', 'HEAD']);
    const wt = path.join(S.HOME, 'worktrees', `${path.basename(repo)}-merge-${mid}`);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    gitRun(repo, ['worktree', 'add', '-b', branch, wt, base]);
    const ident = ['-c', 'user.name=Grayt Bridge', '-c', 'user.email=grayt-bridge@localhost'];
    const merged = [];
    const conflicts = [];
    const skipped = [];
    for (const t of tasks) {
      if (t.status !== 'succeeded') {
        skipped.push({ id: t.id, reason: `status ${t.status}` });
        continue;
      }
      if (t.review === 'rejected') {
        skipped.push({ id: t.id, reason: 'review rejected' });
        continue;
      }
      if (!t.commit) {
        skipped.push({ id: t.id, reason: 'no changes committed' });
        continue;
      }
      try {
        gitRun(wt, [...ident, 'merge', '--no-ff', '-m', `Merge ${t.branch}: ${t.title}`, t.branch]);
        merged.push({ id: t.id, branch: t.branch, review: t.review || null });
      } catch {
        let files = [];
        try {
          files = gitRun(wt, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
        } catch {}
        try {
          gitRun(wt, ['merge', '--abort']);
        } catch {}
        conflicts.push({ id: t.id, branch: t.branch, files });
      }
    }
    const cfg = S.loadConfig();
    const rule = S.folderRule(tasks[0].memory_project || repo) || {};
    let check = null;
    const cmd = a.check === false ? null : a.check_command || tasks[0].check_command || rule.check_command || cfg.check_command;
    if (cmd && merged.length) check = runShell(cmd, wt, Number(cfg.check_timeout_minutes || 10));
    const pending = merged.filter((m) => m.review !== 'approved').map((m) => m.id);
    const result = { branch, worktree: wt, base_commit: base, merged, conflicts, skipped, check, merged_at: S.now() };
    if (g) writeGroup({ ...g, merge: result });
    else writeGroup({ id: mid, title: `Merge of ${ids.length} tasks`, repo, base_commit: base, tasks: ids, created_at: S.now(), merge: result });
    return {
      ...result,
      group: mid,
      diff_stat: gitRun(wt, ['diff', '--stat', base]) || '(no changes)',
      unreviewed_tasks: pending.length ? pending : undefined,
      next:
        `Review the combined change (git -C "${wt}" diff ${base.slice(0, 10)}), run the tests, then merge ${branch} into your branch yourself. ` +
        (conflicts.length ? 'Conflicting branches were left out: resolve them by hand, or give the agent a follow-up on top of the integration branch. ' : '') +
        'bridge_cleanup with this group removes the worktrees afterwards.',
    };
  },

  async bridge_second_opinion(a) {
    const cwd = checkCwd(await defaultCwd(a.cwd));
    let diff;
    let untracked = '';
    const base = a.base || 'HEAD';
    try {
      diff = gitRun(cwd, ['diff', base], { timeout: 30000 });
      if (base === 'HEAD') untracked = gitRun(cwd, ['ls-files', '--others', '--exclude-standard']);
    } catch (e) {
      throw new Error(`Could not get a git diff against ${base} in ${cwd}: ${e.message.split('\n')[0]}`);
    }
    if (!diff.trim() && !untracked.trim()) throw new Error(`No changes against ${base} to review.`);
    const MAX = 150000;
    const cut = diff.length > MAX;
    const prompt = [
      'Claude (another AI coding agent) made the changes below and wants an independent second opinion before calling the work done.',
      'Review them as a skeptical senior engineer. Read the surrounding code in this folder where you need context. Do not edit any files.',
      a.focus ? `What the change is for, and what to look at hardest: ${a.focus}` : '',
      '',
      'Report:',
      '- Findings ranked most severe first. For each: file:line, what is wrong, a concrete input or sequence that triggers it, and the fix you suggest.',
      '- Mark each finding as bug, risk, or nit. Leave out style preferences.',
      '- If you find nothing serious, say so plainly instead of inventing issues.',
      '',
      `--- DIFF (git diff ${base}) ---`,
      cut ? `${diff.slice(0, MAX)}\n...[diff truncated: run \`git diff ${base}\` yourself to see the rest]` : diff,
      untracked ? `\n--- NEW UNTRACKED FILES (read them) ---\n${untracked}` : '',
    ]
      .filter((l) => l !== '')
      .join('\n');
    return handlers.bridge_assign({
      prompt,
      cwd,
      template: 'review',
      sandbox: 'read-only',
      agent: a.agent,
      model: a.model,
      effort: a.effort || 'high',
      title: `Second opinion: ${a.focus ? String(a.focus).slice(0, 60) : `changes vs ${base}`}`,
      requested_by: a.requested_by,
      wait_seconds: a.wait_seconds,
      user_approved: a.user_approved,
      check: false,
    });
  },

  async bridge_pr(a) {
    let branch;
    let repo;
    let defaultTitle;
    let defaultBody;
    if (a.group) {
      const g = readGroup(a.group);
      if (!g.merge) throw new Error('This group has not been merged yet; call bridge_merge first.');
      const unapproved = g.merge.merged.filter((m) => mustTask(m.id).review !== 'approved').map((m) => m.id);
      if (unapproved.length) throw new Error(`Review and approve these tasks first (bridge_review): ${unapproved.join(', ')}`);
      ({ branch } = g.merge);
      repo = g.repo;
      defaultTitle = g.title;
      defaultBody = `Combined work of ${g.merge.merged.length} tasks, each reviewed by Claude:\n\n` + g.merge.merged.map((m) => `- ${mustTask(m.id).title} (${m.id})`).join('\n');
    } else if (a.task_id) {
      const t = mustTask(a.task_id);
      if (!t.branch) throw new Error('This task did not run on its own branch (isolation "worktree"), so there is nothing separate to open a PR from.');
      if (t.review !== 'approved') throw new Error(`Review the task and record it as approved (bridge_review) before opening a PR. Current review: ${t.review || 'none'}.`);
      if (!t.commit) throw new Error('The task committed no changes.');
      branch = t.branch;
      repo = t.repo;
      defaultTitle = t.title;
      const report = readIf(path.join(S.taskDir(t.id), 'result.md'), 3000) || '';
      defaultBody = `${report}\n\n---\nReviewed by Claude: ${t.review_tested || ''}${t.review_notes ? `\n${t.review_notes}` : ''}\nGrayt Bridge task ${t.id}`;
    } else throw new Error('Give task_id or group.');
    const remote = a.remote || 'origin';
    let url;
    try {
      url = gitRun(repo, ['remote', 'get-url', remote]);
    } catch {
      throw new Error(`The repository ${repo} has no remote "${remote}". Add one first (that is the user's call).`);
    }
    if (a.user_approved !== true) {
      throw new Error(
        `Opening a PR publishes code. Ask the user first: "Push branch ${branch} from ${repo} to ${url} and open a pull request?" ` +
          'Call again with user_approved: true only after they say yes.'
      );
    }
    try {
      execFileSync('gh', ['--version'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      throw new Error('The GitHub CLI (gh) is not on PATH. Install it and run "gh auth login", or open the PR by hand.');
    }
    let base = a.base;
    if (!base) {
      try {
        base = gitRun(repo, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]).replace(`${remote}/`, '');
      } catch {
        base = 'main';
      }
    }
    gitRun(repo, ['push', '-u', remote, branch], { timeout: 180000 });
    const args = ['pr', 'create', '--head', branch, '--base', base, '--title', a.title || defaultTitle, '--body', a.body || defaultBody];
    if (a.draft) args.push('--draft');
    let pr;
    try {
      pr = execFileSync('gh', args, { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GH_PROMPT_DISABLED: '1' } }).trim();
    } catch (e) {
      throw new Error(`Branch ${branch} was pushed, but gh could not open the PR: ${String(e.stderr || e.message).split('\n')[0]}`);
    }
    if (a.task_id) S.updateTask(a.task_id, { pr_url: pr });
    if (a.group) writeGroup({ ...readGroup(a.group), pr_url: pr });
    return { pushed: `${branch} -> ${remote} (${url})`, base, pr_url: pr };
  },

  async bridge_estimate(a) {
    const n = Math.min(Math.max(parseInt(a.count || 1, 10) || 1, 1), 8);
    const cfg = S.loadConfig();
    const effort = effortFields(a.effort || tplEffort(a.template, cfg) || cfg.default_effort || 'medium', cfg).effort;
    const agent = a.kind === 'image' ? A.get('codex') : A.pick(a.agent, cfg);
    const one = estimate({ effort, template: a.template, kind: a.kind, agent: agent.name });
    const { total, reasons, gate } = gateCheck(cfg, Array(n).fill(one));
    return {
      per_task: one,
      total,
      needs_user_approval: reasons.length > 0,
      reasons,
      gate: { efforts: gate.efforts, max_minutes: gate.max_minutes, max_usage_percent: gate.max_usage_percent, enabled: gate.enabled !== false },
      agent_usage_now: agent.allowance ? codexUsage() : openCodeToday(cfg),
    };
  },

  async bridge_dashboard() {
    const D = require('./dashboard');
    const file = D.write();
    return { file, url: `file:///${file.replace(/\\/g, '/').replace(/^\/+/, '')}`, note: 'Open it in a browser; it reloads every 30 s and is rewritten after every task.' };
  },

  async memory_read(a) {
    const scopes = a.scope === 'all' ? ['global', 'project'] : [a.scope];
    const notes = [];
    for (const s of scopes) {
      const proj = s === 'project' ? a.project || (await claudeProject()).roots[0] : a.project;
      if (s === 'project' && !proj) continue;
      notes.push(...M.read(s, proj, a.key));
    }
    return { notes };
  },

  async memory_write(a) {
    const proj = a.scope === 'project' ? await defaultCwd(a.project) : a.project;
    return M.write(a.scope, proj, a.key, a.content, a.mode || 'replace', a.author || 'claude');
  },

  async memory_delete(a) {
    const proj = a.scope === 'project' ? await defaultCwd(a.project) : a.project;
    return { deleted: M.remove(a.scope, proj, a.key) };
  },
};

function hint(t) {
  if (t.status === 'succeeded' && t.check_failed) {
    return 'Finished, but the check command still fails. Call bridge_result (see CHECK_FAILED), then fix it yourself or send bridge_followup.';
  }
  if (t.status === 'succeeded') {
    return 'Done. Call bridge_result, check the diff and run the tests yourself, then record the outcome with bridge_review.';
  }
  if (t.status === 'failed') return 'Failed. Call bridge_result with include_log=true to see why.';
  if (t.status === 'cancelled') return 'Cancelled.';
  return 'Still working. Call bridge_wait to block until it finishes, or bridge_status to check later.';
}

// ---------- MCP stdio transport (newline-delimited JSON-RPC 2.0) ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (!method) {
    if (outgoing.has(id)) outgoing.get(id)(msg); // Claude Code answering our roots/list
    return;
  }
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    switch (method) {
      case 'initialize':
        clientRoots = !!(params && params.capabilities && params.capabilities.roots);
        rootsCache = null;
        result = {
          protocolVersion: (params && params.protocolVersion) || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'grayt-bridge', version: VERSION },
          instructions:
            'Grayt Bridge hands coding tasks to the OpenAI Codex CLI or OpenCode on this PC. Assign with bridge_assign, track with bridge_status/bridge_wait, review with bridge_result. Always review and test the output yourself.',
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: TOOLS };
        break;
      case 'tools/call': {
        const name = params && params.name;
        const fn = handlers[name];
        if (!fn) throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
        try {
          const data = await fn((params && params.arguments) || {});
          result = { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        } catch (e) {
          result = { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
        }
        break;
      }
      case 'notifications/roots/list_changed':
        rootsCache = null; // Claude moved to another project or added a folder: ask again next time
        return;
      default:
        if (!isRequest) return; // notifications such as notifications/initialized
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
    if (isRequest) send({ jsonrpc: '2.0', id, result });
  } catch (e) {
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: e.code || -32603, message: e.message } });
  }
}

// Deletes finished task records older than keep_task_days from config.json (0 or unset keeps
// everything). A clean worktree goes with its record; a task whose worktree has uncommitted changes
// is kept whole, and branches are never deleted.
function pruneOldTasks() {
  const days = Number(S.loadConfig().keep_task_days) || 0;
  const out = { removed: [], kept_dirty: [] };
  if (days <= 0) return out;
  const cutoff = Date.now() - days * 86400000;
  for (const t of S.listTasks()) {
    if (!S.FINAL.includes(t.status)) continue;
    if (!(Date.parse(t.finished_at || t.updated_at || t.created_at) < cutoff)) continue;
    if (t.worktree && !t.worktree_removed && fs.existsSync(t.worktree)) {
      try {
        if (git(t.worktree, ['status', '--porcelain'])) throw new Error('dirty');
        execFileSync('git', ['-C', t.repo, 'worktree', 'remove', t.worktree], { windowsHide: true, stdio: 'ignore' });
      } catch {
        out.kept_dirty.push(t.id);
        continue;
      }
    }
    fs.rmSync(S.taskDir(t.id), { recursive: true, force: true });
    out.removed.push(t.id);
  }
  return out;
}

function pruneQuietly() {
  try {
    pruneOldTasks();
  } catch {}
}
setTimeout(pruneQuietly, 2000).unref();
setInterval(pruneQuietly, 6 * 3600 * 1000).unref();

let pending = '';
let inflight = 0;
let ended = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  let nl;
  while ((nl = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    inflight++;
    handle(msg).finally(() => {
      inflight--;
      if (ended && !inflight) process.exit(0);
    });
  }
});
process.stdin.on('end', () => {
  ended = true;
  if (!inflight) process.exit(0);
});
