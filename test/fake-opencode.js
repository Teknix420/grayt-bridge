// Stand-in for the OpenCode CLI, used by test/opencode.js through GRAYT_BRIDGE_OPENCODE_JS.
// Follows WRITE:<path>=<content> and ONFIX:<path>=<content> lines (see fake-agent.js) and emits
// the events `opencode run --format json` does (recorded from OpenCode 1.19.6).
'use strict';

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.19.6-fake');
  process.exit(0);
}
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const sessionID = opt('--session') || `ses_fake${process.pid}`;
const mem = path.join(require('os').tmpdir(), `fake-opencode-${sessionID}.txt`);
const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);

let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  const emit = (type, rest) => process.stdout.write(JSON.stringify({ type, timestamp: Date.now(), sessionID, ...rest }) + '\n');
  if (/^FAIL_NOW$/m.test(prompt)) {
    emit('error', { error: { name: 'ProviderAuthError', data: { message: 'No key for this provider' } } });
    process.exit(1);
  }
  const retry = /ran the project's check command after your work and it failed/.test(prompt);
  if (!opt('--session')) fs.writeFileSync(mem, prompt);
  const brief = opt('--session') && fs.existsSync(mem) ? `${fs.readFileSync(mem, 'utf8')}\n${prompt}` : prompt;
  emit('step_start', { part: { type: 'step-start' } });
  emit('text', { part: { type: 'text', messageID: 'msg_1', text: 'Working on it.' } });
  for (const line of brief.split('\n')) {
    const m = line.match(/^(WRITE|ONFIX):([^=]+)=(.*)$/);
    if (!m || (m[1] === 'ONFIX') !== retry) continue;
    const f = path.join(process.cwd(), m[2].trim());
    fs.writeFileSync(f, m[3] + '\n');
    emit('tool_use', { part: { type: 'tool', tool: 'write', state: { status: 'completed', input: { filePath: f } } } });
  }
  emit('tool_use', { part: { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, metadata: { exit: 0 } } } });
  emit('step_finish', { part: { type: 'step-finish', tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 50, write: 0 } } } });
  emit('text', { part: { type: 'text', messageID: 'msg_2', text: `Did the task.\nARGS ${args.join(' ')}\nPERM ${JSON.stringify(cfg.agent['grayt-bridge'].permission)}` } });
  emit('text', { part: { type: 'text', messageID: 'msg_2', text: 'MEMORY: fake opencode was here' } });
  emit('step_finish', { part: { type: 'step-finish', tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } } });
});
