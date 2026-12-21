// Reads the agent's remaining usage allowance.
// Every agent session (CLI or app) writes rollout logs under $CODEX_HOME/sessions/YYYY/MM/DD/*.jsonl,
// and each turn records a token_count event carrying the account's rate_limits snapshot:
//   rate_limits.primary/secondary = { used_percent, window_minutes, resets_at (unix seconds) }
// We take the newest snapshot across recent session files. It is exact as of its timestamp,
// but only refreshes when some agent session runs a turn.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const SESSIONS = path.join(CODEX_HOME, 'sessions');

function recentFiles(limit = 25) {
  const files = [];
  if (!fs.existsSync(SESSIONS)) return files;
  // Walk newest year/month/day folders first.
  const desc = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort().reverse() : []);
  outer: for (const y of desc(SESSIONS)) {
    for (const m of desc(path.join(SESSIONS, y))) {
      for (const d of desc(path.join(SESSIONS, y, m))) {
        const dir = path.join(SESSIONS, y, m, d);
        for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
          const p = path.join(dir, f);
          files.push({ p, mtime: fs.statSync(p).mtimeMs });
        }
        if (files.length >= limit * 2) break outer;
      }
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

function lastSnapshotIn(file) {
  // Read only the tail; token_count events are near the end.
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      if (!line.includes('"rate_limits"')) continue;
      try {
        const o = JSON.parse(line);
        const rl = o.payload && o.payload.rate_limits;
        if (rl && (rl.primary || rl.secondary)) return { at: o.timestamp, rl };
      } catch {}
    }
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

function windowInfo(w, nowSec) {
  if (!w) return null;
  const reset = w.resets_at || null;
  const expired = reset && reset <= nowSec;
  const used = expired ? 0 : Number(w.used_percent) || 0;
  return {
    used_percent: used,
    remaining_percent: Math.max(0, 100 - used),
    window: w.window_minutes ? describeWindow(w.window_minutes) : null,
    resets_at: reset ? new Date(reset * 1000).toISOString() : null,
    reset_already_passed: !!expired,
  };
}

function describeWindow(min) {
  if (min % 10080 === 0) return `${min / 10080} week`;
  if (min % 1440 === 0) return `${min / 1440} day`;
  if (min % 60 === 0) return `${min / 60} hour`;
  return `${min} min`;
}

function read() {
  let best = null;
  for (const f of recentFiles()) {
    try {
      const s = lastSnapshotIn(f.p);
      if (s && (!best || s.at > best.at)) best = s;
    } catch {}
  }
  if (!best) return { known: false, note: `No agent usage data found under ${SESSIONS}. Run any agent task to record it.` };
  const nowSec = Date.now() / 1000;
  const primary = windowInfo(best.rl.primary, nowSec);
  const secondary = windowInfo(best.rl.secondary, nowSec);
  const windows = [primary, secondary].filter(Boolean);
  const tightest = windows.reduce((a, b) => (b.remaining_percent < a.remaining_percent ? b : a));
  const credits = best.rl.credits || null;
  return {
    known: true,
    remaining_percent: tightest.remaining_percent,
    resets_at: tightest.resets_at,
    primary,
    secondary,
    plan: best.rl.plan_type || null,
    credits: credits && { has_credits: !!credits.has_credits, unlimited: !!credits.unlimited, balance: credits.balance },
    limit_reached: best.rl.rate_limit_reached_type || null,
    as_of: best.at,
    age_minutes: Math.round((Date.now() - Date.parse(best.at)) / 60000),
  };
}

// Decide whether a new task may start.
function guard(cfg) {
  const floor = cfg.usage_floor_percent ?? 5;
  const warnAt = cfg.usage_warn_percent ?? 15;
  const u = read();
  if (!u.known) return { allowed: true, usage: u, warning: 'Agent usage is unknown; proceeding.' };
  if (u.limit_reached || u.remaining_percent < floor) {
    return {
      allowed: false,
      usage: u,
      message:
        `Agent usage is at ${u.remaining_percent}% remaining (floor ${floor}%)` +
        (u.resets_at ? `; it resets at ${u.resets_at}` : '') +
        '. Do the work yourself or wait for the reset. Do not start agent tasks.',
    };
  }
  const out = { allowed: true, usage: u };
  if (u.remaining_percent < warnAt) out.warning = `Agent usage is low: ${u.remaining_percent}% remaining (tasks stop at ${floor}%). Save the agent for the jobs that need it.`;
  const staleAfter = cfg.stale_usage_minutes ?? 180;
  if (staleAfter > 0 && u.age_minutes > staleAfter) out.stale = `Usage snapshot is ${u.age_minutes} minutes old; it refreshes when an agent task runs.`;
  return out;
}

module.exports = { read, guard, SESSIONS, CODEX_HOME };
