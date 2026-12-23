// UserPromptSubmit / SessionStart hook: tells Claude about Codex tasks that finished since this
// Claude session last checked, for the project folder the session is working in.
// Reads the hook's JSON from stdin; prints context text to stdout (which Claude Code adds to the turn).
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = process.env.GRAYT_BRIDGE_HOME || path.join(os.homedir(), '.grayt-bridge');
const FEED = path.join(HOME, 'notifications.jsonl');

let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  try {
    run(JSON.parse(input || '{}'));
  } catch {
    // Never block the user's prompt because of a notification problem.
  }
});

function norm(p) {
  return path.resolve(p || '.').toLowerCase();
}

function run(h) {
  if (!fs.existsSync(FEED)) return;
  const sid = String(h.session_id || 'unknown').replace(/[^A-Za-z0-9_-]/g, '');
  const seenDir = path.join(HOME, 'hook-seen');
  fs.mkdirSync(seenDir, { recursive: true });
  const seenFile = path.join(seenDir, sid);
  const first = !fs.existsSync(seenFile);
  const since = first ? new Date(Date.now() - 60 * 60000).toISOString() : fs.readFileSync(seenFile, 'utf8').trim();
  fs.writeFileSync(seenFile, new Date().toISOString());

  const cwd = norm(h.cwd || process.cwd());
  const items = fs
    .readFileSync(FEED, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((n) => n && n.at > since)
    .filter((n) => {
      const dirs = [n.cwd, n.memory_project].filter(Boolean).map(norm);
      return dirs.some((d) => d === cwd || d.startsWith(cwd + path.sep) || cwd.startsWith(d + path.sep));
    });
  if (!items.length) return;
  const lines = items.map((n) => `- ${n.id} [${n.status}] ${n.title}`);
  process.stdout.write(
    `Grayt Bridge: ${items.length} Codex task(s) for this folder finished since you last checked:\n${lines.join('\n')}\n` +
      'Use bridge_result to review them (and bridge_review to record the outcome).\n'
  );
}
