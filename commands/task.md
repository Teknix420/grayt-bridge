---
description: Hand a task to Codex or OpenCode on this PC (Grayt Bridge). Usage: /grayt-bridge:task [effort] <task>
argument-hint: "[low|medium|high|xhigh] <what the agent should do>"
---

Use the grayt-bridge skill. Hand this task to the user's default agent with `bridge_assign` (pass `agent` only if they named one), working in the current
project folder (leave `cwd` out to use the project Claude Code has open). If the first word is an effort level, use it; otherwise pick one
per the skill. Check `bridge_limits` first. Then wait for it, review the result, test it, and
record the review before reporting back.

Task: $ARGUMENTS
