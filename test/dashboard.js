'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const home = fs.mkdtempSync(path.join(__dirname, 'dashboard-test-'));
process.env.GRAYT_BRIDGE_HOME = home;
process.env.CODEX_HOME = path.join(home, 'codex');
try {
  const S = require('../server/store');
  const M = require('../server/memory');
  const dashboard = require('../server/dashboard');
  assert.match(dashboard.render(), /Remaining <strong>unknown/);

  const png = path.join(home, 'sample #1.png');
  fs.writeFileSync(png, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6V8AAAAASUVORK5CYII=', 'base64'));
  S.writeTask({ id: 'task-success', title: `<script>x</script> & "'`, status: 'succeeded',
    review: 'approved', usage: { input_tokens: 42, output_tokens: 8 }, created_at: '2026-12-01' });
  S.writeTask({ id: 'task-failure', title: 'Build', status: 'failed', error: 'Compiler stopped',
    check: { passed: false, command: 'node check.js' }, created_at: '2026-12-02' });
  S.writeTask({ id: 'task-image', title: 'Preview', status: 'succeeded', kind: 'image',
    images: [{ file: png }], created_at: '2026-12-03' });
  fs.mkdirSync(S.taskDir('broken'));
  fs.writeFileSync(path.join(S.taskDir('broken'), 'task.json'), '{');
  M.write('global', null, 'conventions', 'hello', 'replace', 'claude');
  const project = path.join(home, 'memory', 'projects', 'demo');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'example.md'), '<demo>' + 'x'.repeat(4000) + 'TRUNCATED');

  const out = dashboard.write();
  assert.equal(out, path.join(home, 'dashboard.html'));
  const html = fs.readFileSync(out, 'utf8');
  for (const value of ['task-success', 'task-failure', 'task-image', 'Compiler stopped', 'hello',
    '&lt;script&gt;x&lt;/script&gt; &amp; &quot;&#39;', 'Failed node check.js', 'Total Tokens <b>50</b>',
    'approved <b>1</b>', pathToFileURL(png).href, '&lt;demo&gt;', '<meta http-equiv="refresh" content="30">']) {
    assert.ok(html.includes(value), 'Missing ' + value);
  }
  assert.ok(html.indexOf('task-image') < html.indexOf('task-failure'));
  assert.ok(html.indexOf('task-failure') < html.indexOf('task-success'));
  assert.doesNotMatch(html, /<script>x<\/script>|TRUNCATED/);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('dashboard test passed');
