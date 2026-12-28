// The AI programs Grayt Bridge can hand work to. Each adapter provides:
//   name, label, install                how it is named, and the command that installs it
//   sandboxed, images, allowance        what it can do (see codex.js)
//   resolve()                           how to start it, or null when not installed
//   buildArgs(task, { resultFile, shell })  command line; the prompt always goes in on stdin
//   env(task)                           extra environment variables
//   readEvent(event)                    one JSON output line -> { session, usage, error, text, command, files }
//   writesResult                        true when it writes the final report file itself
'use strict';

const fs = require('fs');
const path = require('path');
const S = require('../store');

const ALL = { codex: require('./codex'), opencode: require('./opencode') };
const NAMES = Object.keys(ALL);
const DEFAULT_DAILY_LIMIT = 20;
const DAILY = path.join(S.HOME, 'daily-tasks.json');

function get(name) {
  const a = ALL[name || 'codex']; // tasks saved before 0.7 have no agent field
  if (!a) throw new Error(`Unknown agent ${name}. Choose one of: ${NAMES.join(', ')}.`);
  return a;
}

function installed() {
  // Tests stand in fake programs; then only those count, whatever this PC has.
  const fakes = NAMES.filter((n) => process.env[n === 'codex' ? 'GRAYT_BRIDGE_AGENT_JS' : 'GRAYT_BRIDGE_OPENCODE_JS']);
  return (fakes.length ? fakes : NAMES).filter((n) => ALL[n].resolve());
}

// The agent for a new task: the one asked for, else the user's default_agent, else the only one installed.
function pick(asked, cfg) {
  const have = installed();
  const name = asked || cfg.default_agent;
  if (name) {
    const a = get(name);
    if (!have.includes(name)) throw new Error(`${a.label} is not installed on this PC. Install it with: ${a.install}`);
    return a;
  }
  if (have.length === 1) return get(have[0]);
  if (!have.length) throw new Error(`No AI program found. Install one: ${NAMES.map((n) => `${ALL[n].label} (${ALL[n].install})`).join(' or ')}.`);
  throw new Error(
    `Both Codex and OpenCode are installed and no default is set. Ask the user which one to use, then pass it as agent. ` +
      `To stop being asked, they can set "default_agent" to "codex" or "opencode" in ${S.CONFIG_FILE}.`
  );
}

function modelFor(agent, asked, cfg) {
  if (agent.name !== 'opencode') return asked || cfg.default_model || null;
  const m = asked || (cfg.opencode && cfg.opencode.model) || null;
  if (m && !/^[\w.-]+\/[\w.:@/-]+$/.test(m)) throw new Error(`OpenCode models are written provider/model, for example ollama/qwen3-coder. Got: ${m}`);
  return m;
}

// ---------- daily limit, for agents whose remaining usage can't be read ----------

// Ollama models that run on this PC cost nothing. Its cloud models do.
function isFree(agent, model) {
  return agent.name === 'opencode' && /^ollama\//i.test(model || '') && !/[:-]cloud$/i.test(model);
}

function dayOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function daily(cfg) {
  const raw = cfg.opencode && cfg.opencode.daily_task_limit;
  const limit = raw === undefined || raw === null ? DEFAULT_DAILY_LIMIT : Number(raw);
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`opencode.daily_task_limit in ${S.CONFIG_FILE} must be a whole number, 0 or more.`);
  let used = 0;
  try {
    const s = JSON.parse(fs.readFileSync(DAILY, 'utf8'));
    if (s.date === today()) used = Number(s.opencode) || 0;
  } catch {}
  return { used, limit, left: Math.max(0, limit - used) };
}

const today = () => dayOf(new Date());

// Counts n new tasks against today's limit, or refuses them all. Returns the day they count for.
function takeDaily(agent, model, cfg, n = 1) {
  if (agent.allowance || isFree(agent, model)) return null;
  return S.withLock(() => {
    const d = daily(cfg);
    if (d.used + n > d.limit) {
      throw new Error(
        `${agent.label} daily limit: ${d.used} of ${d.limit} tasks used today, and this needs ${n}. It starts again at midnight. ` +
          `Do the work yourself, or the user can raise opencode.daily_task_limit in ${S.CONFIG_FILE}. Local Ollama models don't count.`
      );
    }
    const date = today();
    fs.writeFileSync(DAILY, JSON.stringify({ date, opencode: d.used + n }));
    return date;
  });
}

// Takes n tasks that never ran off the count, unless a new day has started since they were counted.
function giveBackDaily(agent, model, date, n = 1) {
  if (agent.allowance || isFree(agent, model)) return;
  S.withLock(() => {
    try {
      const s = JSON.parse(fs.readFileSync(DAILY, 'utf8'));
      if (s.date === date) fs.writeFileSync(DAILY, JSON.stringify({ date, opencode: Math.max(0, s.opencode - n) }));
    } catch {}
  });
}

module.exports = { ALL, NAMES, get, installed, pick, modelFor, isFree, daily, dayOf, takeDaily, giveBackDaily };
