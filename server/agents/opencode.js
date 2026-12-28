// Adapter for OpenCode (`opencode run`), which can use many providers' models, including local
// Ollama ones. See index.js for what an adapter provides.
//
// OpenCode has no OS sandbox, only its own permission rules: a shell command it runs can still
// reach anything the user can. So the server lets it edit only in a separate worktree, and only
// in folders the user approved for it ("opencode": true).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { onPath } = require('./find');

const AGENT = 'grayt-bridge';

function resolve() {
  const override = process.env.GRAYT_BRIDGE_OPENCODE_JS;
  if (override && fs.existsSync(override)) return { cmd: process.execPath, pre: [override] };
  const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  const known = [path.join(os.homedir(), '.opencode', 'bin', exe)];
  // The npm package's real program; the .cmd shim beside it would need a shell.
  if (process.env.APPDATA) known.unshift(path.join(process.env.APPDATA, 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'));
  for (const file of known) if (fs.existsSync(file)) return { cmd: file, pre: [] };
  const found = onPath('opencode');
  if (!found) return null;
  return /\.(cmd|bat)$/i.test(found) ? { cmd: 'opencode.cmd', pre: [], shell: true } : { cmd: found, pre: [] };
}

function buildArgs(t, { shell }) {
  // OpenCode takes its folder from the PWD variable before the process's real folder, so env()
  // sets that too. Paths are left out behind a Windows .cmd shim, where they would need quoting.
  const args = ['run', '--pure', '--format', 'json', '--agent', AGENT, '--variant', t.effort];
  if (!shell) args.push('--dir', t.cwd);
  if (t.resume_session) args.push('--session', t.resume_session);
  if (t.model) args.push('--model', t.model);
  if (shell && (t.attach_images || []).length) throw new Error('Reference images need OpenCode installed with npm or its own installer.');
  for (const img of t.attach_images || []) args.push('--file', img);
  return args;
}

// Rules are checked in order and the last match wins.
function permissions(t) {
  const readOnly = t.sandbox === 'read-only';
  const web = t.network ? 'allow' : 'deny';
  const read = { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny', '*.env.example': 'allow' };
  const rules = {
    '*': readOnly ? 'deny' : 'allow',
    read,
    task: 'deny', // its helper agents would run under their own, looser rules
    external_directory: 'deny',
    webfetch: web,
    websearch: web,
    question: 'deny',
  };
  if (readOnly) return { ...rules, glob: 'allow', grep: 'allow', list: 'allow' };
  const edit = { '*': 'allow' };
  for (const g of t.protected_paths || []) {
    const glob = String(g).replace(/\\/g, '/').replace(/^\.\//, '');
    edit[glob] = 'deny';
    if (glob.startsWith('**/')) edit[glob.slice(3)] = 'deny';
  }
  return { ...rules, edit };
}

// OpenCode merges this over the user's own config, with the rules on a dedicated agent. The project's
// config is not loaded at all: it could loosen the rules, or start programs (MCP servers) by itself,
// even in a read-only task.
function env(t) {
  let base = {};
  try {
    base = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
  } catch {}
  return {
    PWD: t.cwd,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...base,
      share: 'disabled',
      autoupdate: false,
      agent: { ...(base.agent || {}), [AGENT]: { mode: 'primary', description: 'Grayt Bridge task', permission: permissions(t) } },
    }),
  };
}

function readEvent(ev) {
  const out = {};
  if (ev.sessionID) out.session = ev.sessionID;
  const part = ev.part || {};
  if (ev.type === 'step_finish' && part.tokens) {
    const k = part.tokens;
    const cache = k.cache || {};
    out.usage = {
      input_tokens: (k.input || 0) + (cache.read || 0) + (cache.write || 0),
      cached_input_tokens: cache.read || 0,
      output_tokens: (k.output || 0) + (k.reasoning || 0),
      reasoning_output_tokens: k.reasoning || 0,
    };
  }
  if (ev.type === 'text' && part.text) out.text = { message: part.messageID, text: part.text };
  if (ev.type === 'error') {
    const e = ev.error || {};
    out.error = (e.data && e.data.message) || e.message || e.name || 'OpenCode reported an error';
  }
  if (ev.type === 'tool_use' && part.state) {
    const st = part.state;
    const input = st.input || {};
    if (part.tool === 'bash') out.command = { text: String(input.command || ''), exit: st.status === 'error' ? 'refused' : (st.metadata || {}).exit };
    else if (['write', 'edit'].includes(part.tool) && st.status === 'completed') out.files = [`${part.tool} ${input.filePath}`];
    else if (part.tool === 'apply_patch' && st.status === 'completed') out.files = ((st.metadata || {}).files || []).map((f) => `patch ${f.filePath || f.relativePath || f}`);
  }
  return out;
}

module.exports = {
  name: 'opencode',
  label: 'OpenCode',
  sandboxed: false,
  images: false,
  allowance: false,
  writesResult: false, // the runner saves the last message as the report
  install: 'npm install -g opencode-ai',
  resolve,
  buildArgs,
  env,
  permissions,
  readEvent,
};
