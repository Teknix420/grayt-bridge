// Shared memory that Claude and the agents (Codex, OpenCode) read and write.
// Notes are plain Markdown files, one per key, so people can read and edit them too:
//   <home>/memory/global/<key>.md
//   <home>/memory/projects/<project-slug>/<key>.md   (+ _path.txt naming the folder)
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const S = require('./store');

const ROOT = path.join(S.HOME, 'memory');
const INJECT_LIMIT = 12000; // characters of memory injected into an agent's prompt

// Notes for a folder belong to its git repository (main checkout), so worktrees share them.
function projectRoot(cwd) {
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (common) return path.resolve(path.dirname(common));
  } catch {}
  return path.resolve(cwd);
}

function slug(projectPath) {
  const p = path.resolve(projectPath).toLowerCase();
  const base = path.basename(p).replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'root';
  return `${base}-${crypto.createHash('sha1').update(p).digest('hex').slice(0, 8)}`;
}

function scopeDir(scope, project) {
  if (scope === 'global') return path.join(ROOT, 'global');
  if (scope === 'project') {
    if (!project) throw new Error('project (a folder path) is required for project scope.');
    const root = projectRoot(project);
    const dir = path.join(ROOT, 'projects', slug(root));
    fs.mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, '_path.txt');
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, root);
    return dir;
  }
  throw new Error('scope must be "global" or "project".');
}

function checkKey(key) {
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(String(key || ''))) {
    throw new Error('key must be 1-80 characters: letters, digits, space, _ . -');
  }
  return String(key).trim();
}

function read(scope, project, key) {
  const dir = scopeDir(scope, project);
  fs.mkdirSync(dir, { recursive: true });
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  const notes = files
    .map((f) => {
      const k = f.slice(0, -3);
      const st = fs.statSync(path.join(dir, f));
      return { scope, key: k, updated_at: st.mtime.toISOString(), content: fs.readFileSync(path.join(dir, f), 'utf8') };
    })
    .filter((n) => !key || n.key === key)
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  return notes;
}

function write(scope, project, key, content, mode = 'replace', author = 'claude') {
  const dir = scopeDir(scope, project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${checkKey(key)}.md`);
  const text = String(content || '').trim();
  if (mode === 'append') {
    const line = `- ${text} _(${author}, ${S.now().slice(0, 10)})_\n`;
    fs.appendFileSync(file, line);
  } else if (mode === 'replace') {
    fs.writeFileSync(file, text + '\n');
  } else {
    throw new Error('mode must be "replace" or "append".');
  }
  return { scope, key: checkKey(key), file };
}

function remove(scope, project, key) {
  const file = path.join(scopeDir(scope, project), `${checkKey(key)}.md`);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

// Block of memory text to put in front of a task.
function promptBlock(cwd, maxChars) {
  const limit = maxChars || INJECT_LIMIT;
  const sections = [];
  for (const [label, notes] of [
    ['Global notes', read('global')],
    ['Project notes', read('project', cwd)],
  ]) {
    if (!notes.length) continue;
    sections.push(`## ${label}\n` + notes.map((n) => `### ${n.key}\n${n.content.trim()}`).join('\n\n'));
  }
  if (!sections.length) return '';
  let text = sections.join('\n\n');
  if (text.length > limit) text = text.slice(0, limit) + '\n...[memory truncated]';
  return `--- SHARED MEMORY (notes kept by Claude and the coding agents) ---\n${text}\n`;
}

// Save back what a finished task learned: lines starting "MEMORY:" in the agent's report,
// plus a one-line entry in the project's task log.
function saveTaskOutcome(task, report) {
  try {
    const learned = String(report || '')
      .split('\n')
      .map((l) => l.trim().replace(/^[-*]\s*/, ''))
      .filter((l) => /^MEMORY:/i.test(l))
      .map((l) => l.replace(/^MEMORY:\s*/i, '').trim())
      .filter(Boolean)
      .slice(0, 10);
    for (const fact of learned) write('project', task.memory_project || task.cwd, 'agent-learnings', fact, 'append', 'agent');
    write(
      'project',
      task.memory_project || task.cwd,
      'task-log',
      `${task.id} [${task.status}] ${task.title}${task.branch ? ` (branch ${task.branch})` : ''}`,
      'append',
      'grayt-bridge'
    );
  } catch {}
}

module.exports = { read, write, remove, promptBlock, saveTaskOutcome, projectRoot, ROOT };
