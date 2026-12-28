'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { pathToFileURL } = require('url');
const S = require('./store');
const limits = require('./limits');

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => entities[ch]);
}

function field(value) {
  return typeof value === 'string' || typeof value === 'number' ? value : '';
}

function tokens(task) {
  const count = n => Number.isFinite(n) && n >= 0 ? n : 0;
  return count(task.usage?.input_tokens) + count(task.usage?.output_tokens);
}

function taskRow(t, now) {
  const end = t.finished_at ? Date.parse(field(t.finished_at)) : now;
  const seconds = Math.round((end - Date.parse(field(t.started_at))) / 1000);
  const check = t.check && typeof t.check.passed === 'boolean'
    ? (t.check.passed ? 'Passed' : 'Failed') + ' ' + field(t.check.command) : '';
  const values = [t.id, t.title, t.status, t.review, t.agent || 'codex', t.effort, t.cwd, t.branch, t.created_at,
    Number.isFinite(seconds) ? seconds : '', tokens(t), String(field(t.error)).slice(0, 200),
    check, t.parent_task, t.group];
  return '<tr>' + values.map(v => '<td>' + (escape(field(v)) || '—') + '</td>').join('') + '</tr>';
}

function counts(tasks, key, states) {
  const totals = new Map(states.map(state => [state, 0]));
  for (const t of tasks) {
    const state = field(t[key]) || 'Unspecified';
    totals.set(state, (totals.get(state) || 0) + 1);
  }
  return Array.from(totals, ([name, count]) => `<li>${escape(name)} <b>${count}</b></li>`).join('');
}

function usageGauge() {
  let cfg = {}, usage = {};
  try { cfg = S.loadConfig(); } catch {}
  try { usage = limits.read(); } catch {}
  const floor = Number(cfg.usage_floor_percent ?? 5);
  const warn = Number(cfg.usage_warn_percent ?? 15);
  const percent = usage.remaining_percent;
  let gauge = '<strong>unknown</strong>';
  if (usage.known && Number.isFinite(percent)) {
    const tone = percent < floor ? 'low' : percent < warn ? 'warn' : 'ok';
    gauge = `<strong>${percent}%</strong> <progress class="${tone}" aria-label="Remaining Usage" value="${percent}" max="100"></progress>`;
  }
  return `<p>Remaining ${gauge}</p><p>Floor ${floor}% · Warning ${warn}%</p>
    <p>Resets at ${escape(usage.resets_at || 'unknown')} · As of ${escape(usage.as_of || 'unknown')}</p>`;
}

function gallery(tasks) {
  const figures = [];
  for (const t of tasks) {
    if (t.kind !== 'image' || !Array.isArray(t.images)) continue;
    for (const image of t.images) {
      if (typeof image?.file !== 'string') continue;
      const file = image.file.replace(/\\/g, '/');
      // Only embed local absolute paths. A double slash can identify a network share.
      if (file.startsWith('//')) continue;
      let url;
      if (/^[A-Za-z]:\//.test(file)) {
        url = pathToFileURL(process.platform === 'win32' ? file : '/' + file).href;
      } else if (file.startsWith('/')) {
        url = pathToFileURL(file).href;
      } else continue;
      figures.push(`<figure><img loading="lazy" src="${escape(url)}" alt=""><figcaption>${escape(field(t.title))}</figcaption></figure>`);
      if (figures.length === 60) return figures.join('');
    }
  }
  return figures.join('') || '<p>No images.</p>';
}

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch { return []; }
}

function notes(dir, label) {
  const items = [];
  for (const entry of entries(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try {
      const content = fs.readFileSync(path.join(dir, entry.name), 'utf8').slice(0, 4000);
      items.push(`<details><summary>${escape(entry.name.slice(0, -3))}</summary><pre>${escape(content)}</pre></details>`);
    } catch { /* A note may have been removed since listing. */ }
  }
  return `<h3>${escape(label)}</h3>${items.join('') || '<p>No notes.</p>'}`;
}

function render() {
  const now = Date.now();
  let all;
  try { all = S.listTasks(); } catch { all = []; }
  const tasks = all.filter(t => typeof t.id === 'string').map(t => {
    if (!S.FINAL.includes(t.status)) {
      try { return S.reconcile(t); } catch {}
    }
    return t;
  });
  const memory = path.join(S.HOME, 'memory');
  const projects = path.join(memory, 'projects');
  const columns = ['ID', 'Title', 'Status', 'Review', 'Agent', 'Effort', 'Working Directory', 'Branch',
    'Created At', 'Duration (s)', 'Tokens', 'Error', 'Check', 'Parent Task', 'Group'];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30"><title>Grayt Bridge Dashboard</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f6f9;color:#192c3b;font:1rem/1.5 system-ui,sans-serif}
main{max-width:96rem;margin:auto;padding:clamp(1rem,3vw,3rem)}header p,h1,h2,h3{margin:0}
section{background:white;border:1px solid #cdd7df;border-radius:.6rem;padding:1rem;margin-top:1rem}
h2{font-size:1.25rem}h3{font-size:1rem;margin-top:.8rem}p,ul{margin:.4rem 0}
ul,.gallery{display:flex;flex-wrap:wrap;gap:.5rem 1rem}ul{list-style:none;padding:0}
.scroll{overflow-x:auto}table{border-collapse:collapse;font-size:.875rem}td,th{text-align:left;padding:.5rem;vertical-align:top;border-bottom:1px solid #dae1e6}
th{white-space:nowrap}td,figcaption,summary{overflow-wrap:anywhere}td{min-width:6rem}td:nth-child(2),td:nth-child(7){min-width:12rem}
progress{width:min(16rem,60%)}.ok{accent-color:#19734d}.warn{accent-color:#a36500}.low{accent-color:#b22e34}
figure{margin:.5rem 0;width:10rem}img{width:100%;height:8rem;object-fit:contain;background:#edf1f5}
summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body><main><header><h1>Grayt Bridge Dashboard</h1><p>Generated ${new Date(now).toISOString()}</p></header>
<section><h2>Codex Usage Allowance</h2>${usageGauge()}</section>
<section><h2>Task Summary</h2><p>Total Tokens <b>${tasks.reduce((sum, t) => sum + tokens(t), 0)}</b></p>
<h3>Status</h3><ul>${counts(tasks, 'status', ['queued', 'running', ...S.FINAL])}</ul>
<h3>Review</h3><ul>${counts(tasks, 'review', ['pending', 'approved', 'changes_requested', 'rejected'])}</ul></section>
<section><h2>Tasks</h2><div class="scroll"><table><thead><tr>${columns.map(c => `<th scope="col">${c}</th>`).join('')}</tr></thead>
<tbody>${tasks.slice(0, 200).map(t => taskRow(t, now)).join('')}</tbody></table></div>${tasks.length ? '' : '<p>No tasks.</p>'}</section>
<section><h2>Image Gallery</h2><div class="gallery">${gallery(tasks)}</div></section>
<section><h2>Memory Browser</h2>${notes(path.join(memory, 'global'), 'Global')}
${entries(projects).filter(p => p.isDirectory()).map(p => notes(path.join(projects, p.name), p.name)).join('')}</section>
</main></body></html>`;
}

function write(outFile = path.join(S.HOME, 'dashboard.html')) {
  const html = render();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = outFile + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, html);
    fs.renameSync(tmp, outFile);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return outFile;
}

module.exports = { render, write };
if (require.main === module) console.log(write());
