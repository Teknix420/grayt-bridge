// Adapter for the OpenAI Codex CLI (`codex exec`). See index.js for what an adapter provides.
'use strict';

const fs = require('fs');
const path = require('path');
const { onPath } = require('./find');

// How to start it: { cmd, pre, shell }, or null when it is not installed.
function resolve() {
  const override = process.env.GRAYT_BRIDGE_AGENT_JS;
  if (override && fs.existsSync(override)) return { cmd: process.execPath, pre: [override] };
  if (process.env.APPDATA) {
    const js = path.join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(js)) return { cmd: process.execPath, pre: [js] };
  }
  if (!onPath('codex')) return null;
  return { cmd: process.platform === 'win32' ? 'codex.cmd' : 'codex', pre: [], shell: process.platform === 'win32' };
}

function buildArgs(t, { resultFile }) {
  const args = ['exec'];
  if (t.resume_session) args.push('resume', t.resume_session);
  // -i takes several values, so it must be followed by another flag, not the "-" prompt marker.
  for (const img of t.attach_images || []) args.push('-i', img);
  args.push('--json', '--skip-git-repo-check', '-o', resultFile);
  if (!t.resume_session) {
    args.push('-C', t.cwd, '-s', t.sandbox);
  } else {
    // `exec resume` has no -C/-s flags: the runner sets cwd, and the sandbox goes via config
    // so it can't silently fall back to the user's config.toml default.
    args.push('-c', `sandbox_mode="${t.sandbox}"`);
  }
  if (t.model) args.push('-m', t.model);
  args.push('-c', `model_reasoning_effort=${t.effort}`);
  args.push('-c', 'approval_policy="never"');
  if (t.sandbox === 'workspace-write') {
    args.push('-c', `sandbox_workspace_write.network_access=${t.network ? 'true' : 'false'}`);
  }
  args.push('-'); // prompt from stdin
  return args;
}

function readEvent(ev) {
  if (ev.type === 'thread.started' && ev.thread_id) return { session: ev.thread_id };
  if (ev.type === 'turn.completed' && ev.usage) return { usage: ev.usage };
  if (ev.type === 'turn.failed' || ev.type === 'error') {
    return { error: (ev.error && ev.error.message) || ev.message || 'Codex reported an error' };
  }
  if (ev.type === 'item.completed' && ev.item) {
    const it = ev.item;
    if (it.type === 'command_execution') return { command: { text: String(it.command || ''), exit: it.exit_code } };
    if (it.type === 'file_change' && Array.isArray(it.changes)) return { files: it.changes.map((c) => `${c.kind || 'change'} ${c.path}`) };
  }
  return {};
}

module.exports = {
  name: 'codex',
  label: 'Codex',
  sandboxed: true, // has an OS sandbox
  images: true, // has a built-in image model
  allowance: true, // remaining usage can be read (limits.js)
  writesResult: true, // writes the final report itself (-o)
  install: 'npm install -g @openai/codex',
  resolve,
  buildArgs,
  env: () => ({}),
  readEvent,
};
