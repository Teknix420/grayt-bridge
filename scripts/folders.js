#!/usr/bin/env node
// Manage the folders the AI agents may work in (allowed_folders in ~/.grayt-bridge/config.json).
// This is for the PERSON at the keyboard. It is not an MCP tool, and every change needs a
// typed confirmation in a real terminal, so an agent running it through a non-interactive
// shell (as Claude, Codex and OpenCode do) is refused.
//
//   folders list
//   folders add <path> [--network] [--full-access]
//   folders remove <path>
//   folders network <path> on|off
//   folders full-access <path> on|off
//   folders opencode <path> on|off      let OpenCode work there (it has no sandbox)
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const S = require('../server/store');

const [cmd, target, ...rest] = process.argv.slice(2);

function readRaw() {
  if (!fs.existsSync(S.CONFIG_FILE)) return { allowed_folders: [] };
  return JSON.parse(fs.readFileSync(S.CONFIG_FILE, 'utf8'));
}

function save(cfg) {
  fs.mkdirSync(path.dirname(S.CONFIG_FILE), { recursive: true });
  const tmp = `${S.CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  fs.renameSync(tmp, S.CONFIG_FILE);
}

const same = (a, b) => {
  const n = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
};

function list(cfg) {
  const folders = (cfg.allowed_folders || []).map((f) => (typeof f === 'string' ? { path: f } : f));
  const follow = cfg.follow_claude_project !== false;
  console.log(follow ? 'Codex may always work in the project Claude Code has open (follow_claude_project). OpenCode needs its own approval per folder.' : 'Following Claude\'s project is OFF (follow_claude_project: false).');
  if (!folders.length) return console.log(follow ? 'No extra approved folders.' : 'No approved folders. No task can run until you add one.');
  console.log(`Approved folders (${S.CONFIG_FILE}):`);
  for (const f of folders) {
    const flags = [f.network ? 'network ON' : 'network off', f.allow_full_access ? 'FULL ACCESS allowed' : null, f.opencode ? 'OpenCode allowed (no sandbox)' : null, f.check_command ? `check: ${f.check_command}` : null]
      .filter(Boolean)
      .join(', ');
    console.log(`  ${f.path}  [${flags}]${fs.existsSync(f.path) ? '' : '  (folder missing)'}`);
  }
}

function confirm(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('Refused: changing approved folders needs a person to confirm in an interactive terminal.');
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) =>
    rl.question(`${question}\nType yes to confirm: `, (a) => {
      rl.close();
      res(a.trim().toLowerCase() === 'yes');
    })
  );
}

function usage() {
  console.log(
    'Usage:\n  folders list\n  folders add <path> [--network] [--full-access]\n  folders remove <path>\n  folders network <path> on|off\n  folders full-access <path> on|off\n  folders opencode <path> on|off'
  );
  process.exit(1);
}

(async () => {
  const cfg = readRaw();
  cfg.allowed_folders = (cfg.allowed_folders || []).map((f) => (typeof f === 'string' ? { path: f } : f));
  if (!cmd || cmd === 'list') return list(cfg);
  if (!target) usage();
  const abs = path.resolve(target);
  const entry = cfg.allowed_folders.find((f) => same(f.path, abs));

  let question;
  let apply;
  if (cmd === 'add') {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      console.error(`Not a folder: ${abs}`);
      process.exit(1);
    }
    if (entry) {
      console.error(`Already approved: ${entry.path}`);
      process.exit(1);
    }
    const network = rest.includes('--network');
    const full = rest.includes('--full-access');
    question = `Let agents read and change files in ${abs}${network ? ', with network access' : ''}${full ? ', and allow running it with NO sandbox' : ''}?`;
    apply = () => cfg.allowed_folders.push({ path: abs, network, allow_full_access: full });
  } else if (cmd === 'remove') {
    if (!entry) {
      console.error(`Not in the list: ${abs}`);
      process.exit(1);
    }
    question = `Stop agents working in ${entry.path}?`;
    apply = () => (cfg.allowed_folders = cfg.allowed_folders.filter((f) => f !== entry));
  } else if (cmd === 'network' || cmd === 'full-access') {
    const v = rest[0];
    if (!entry || !['on', 'off'].includes(v)) usage();
    const key = cmd === 'network' ? 'network' : 'allow_full_access';
    question = `Turn ${cmd} ${v.toUpperCase()} for ${entry.path}?`;
    apply = () => (entry[key] = v === 'on');
  } else if (cmd === 'opencode') {
    const v = rest[0];
    if (!['on', 'off'].includes(v)) usage();
    if (v === 'off') {
      if (!entry) usage();
      question = `Stop OpenCode working in ${entry.path}?`;
      apply = () => (entry.opencode = false);
    } else {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        console.error(`Not a folder: ${abs}`);
        process.exit(1);
      }
      question =
        `Let OpenCode work in ${abs}?\n` +
        'OpenCode has no sandbox. It edits on a separate branch, but a command it runs could still read or change\n' +
        'files outside this folder and use the network, and Grayt Bridge cannot undo that.';
      apply = () => {
        if (entry) entry.opencode = true;
        else cfg.allowed_folders.push({ path: abs, network: false, allow_full_access: false, opencode: true });
      };
    }
  } else usage();

  if (!(await confirm(question))) return console.log('Nothing changed.');
  apply();
  save(cfg);
  console.log('Saved. New tasks use it at once; no restart needed.');
  list(cfg);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
