// Stand-in for the agent CLI, used by test/features.js through GRAYT_BRIDGE_AGENT_JS.
// Reads the prompt on stdin and follows simple commands in it:
//   WRITE:<relative path>=<content>   writes a file in the working folder
//   ONFIX:<relative path>=<content>   writes a file only in an automatic check-retry turn
//   SLEEP:<seconds>                   waits silently (to test stall handling)
// Emits the same JSON events codex exec --json does and writes the -o report file.
'use strict';

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const cwd = opt('-C') || process.cwd();
const out = opt('-o');
const ri = args.indexOf('resume');
const session = ri >= 0 ? args[ri + 1] : `fake-${process.pid}-${Date.now()}`;

let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', async () => {
  const emit = (ev) => process.stdout.write(JSON.stringify(ev) + '\n');
  emit({ type: 'thread.started', thread_id: session });
  const retry = /ran the project's check command after your work and it failed/.test(prompt);
  // Remember each session's first brief, as real agent does, so a resumed turn can act on it.
  const mem = path.join(require('os').tmpdir(), `fake-agent-${session.replace(/[^\w-]/g, '')}.txt`);
  if (ri < 0) fs.writeFileSync(mem, prompt);
  const brief = ri >= 0 && fs.existsSync(mem) ? `${fs.readFileSync(mem, 'utf8')}\n${prompt}` : prompt;
  for (const line of brief.split('\n')) {
    let m = line.match(/^(WRITE|ONFIX):([^=]+)=(.*)$/);
    if (m && (m[1] === 'WRITE' ? !retry : retry)) {
      const f = path.join(cwd, m[2].trim());
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, m[3] + '\n');
      emit({ type: 'item.completed', item: { type: 'file_change', changes: [{ kind: 'add', path: f }] } });
    }
    m = line.match(/^SLEEP:(\d+)$/);
    if (m) await new Promise((r) => setTimeout(r, Number(m[1]) * 1000));
  }
  emit({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 10 } });
  if (out) fs.writeFileSync(out, `${retry ? 'Fixed the failing check.' : 'Did the task.'}\nMEMORY: fake agent was here\n`);
});
