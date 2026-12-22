---
description: Hand a task to Codex on this PC (Grayt Bridge). Usage: /grayt-bridge:task [effort] <task>
argument-hint: "[low|medium|high|xhigh] <what Codex should do>"
---

Use the grayt-bridge skill. Hand this task to Codex with `bridge_assign`, working in the current
project folder (leave `cwd` out to use the project Claude Code has open). If the first word is an effort level, use it; otherwise pick one
per the skill. Check `bridge_limits` first. Then wait for it, review the result, test it, and
record the review before reporting back.

Task: $ARGUMENTS
