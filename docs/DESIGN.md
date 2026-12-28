# Grayt Bridge design

Grayt Bridge is a Claude Code plugin that lets any Claude session on this PC (project
coordinators, threads, the desktop app, the CLI) hand work to the locally installed Codex CLI,
track it, and review it. Claude stays responsible for the result: every Codex task ends in a
Claude review.

## Findings from this PC (2026-12-10)

| Item | Finding |
|---|---|
| Codex CLI | `codex-cli 0.175.0`, npm global: `%APPDATA%\npm\node_modules\@openai\codex\bin\codex.js` |
| Non-interactive mode | `codex exec` with prompt on stdin (`-`), `--json` event stream, `-o` final message file |
| Model / effort | `-m <model>`, `-c model_reasoning_effort=low\|medium\|high\|xhigh` (config default: gpt-6.2-astra, medium) |
| Sandbox | `-s read-only\|workspace-write\|danger-full-access`; network via `-c sandbox_workspace_write.network_access=` |
| Approvals | `-c approval_policy="never"`: nothing ever waits for a click; anything the sandbox blocks just fails |
| Follow-ups | `codex exec resume <session id>` continues the same Codex conversation |
| Images | Codex's built-in image tool writes to `~/.codex/generated_images/<session id>/*.png` (1254x1254) |
| Usage left | Every Codex turn logs `rate_limits` (used %, window, reset time) in `~/.codex/sessions/**/rollout-*.jsonl` |
| `.git` in sandbox | `workspace-write` keeps `.git` read-only, so Codex cannot commit; Grayt Bridge commits for it |
| Setup in Codex itself | **None required.** Every setting is passed per task on the command line |

Not used: OpenAI's own `codex` plugin for Claude Code (`openai/codex-plugin-cc`, slash-command
based). Grayt Bridge differs by exposing MCP tools (usable by coordinator and thread sessions,
not just typed commands), a persistent cross-session queue, approved-folder allowlist, usage
floor, shared memory, review gate, rollback and image pipeline.

## Architecture

```
Claude session ──stdio MCP──> server/server.js ──spawn detached──> server/runner.js ──> codex exec
      ▲                              │                                    │
      │ hooks/notify.js              └──── ~/.grayt-bridge/ (state) <─────┘
      └──── notifications.jsonl            tasks/<id>/ task.json prompt.md events.jsonl
                                                       stderr.log result.md runner.log
                                           memory/ global/*.md projects/<slug>/*.md
                                           worktrees/  config.json  notifications.jsonl
```

- **No dependencies.** Plain Node (>=18) implementing MCP's newline-delimited JSON-RPC.
- **Tasks outlive sessions.** Each task gets a detached runner process; state is files on disk,
  so any Claude session can check any task, and a closed session doesn't kill work.
- **Queue.** Runners take a slot under a cross-process lock; `max_parallel` (default 2) run at
  once, the rest wait as `queued`. A runner that dies is reported as failed, not stuck.
- **Timeouts.** `task_timeout_minutes` (default 60) kills a runaway Codex process tree.

## Agents (v0.7)

`server/agents/` holds one adapter per AI program: how to find it, its command line, how to read
its events, and what it can do (`sandboxed`, `images`, `allowance`). The runner and server ask the
adapter instead of assuming Codex. A task keeps its `agent`; tasks from before 0.7 count as Codex.

OpenCode (checked against 1.19.6):
- `opencode run --format json` prints `text`, `tool_use`, `step_finish` and `error` events, each with
  `sessionID`. There is no report file, so the runner saves the last message that has text.
- It takes its working folder from the **`PWD` variable** before the process's real folder. Without
  setting `PWD` it edits whatever folder Claude Code was started in.
- `--auto` is never used. The rules go on a dedicated agent passed in `OPENCODE_CONFIG_CONTENT`,
  and `OPENCODE_DISABLE_PROJECT_CONFIG` keeps the project's config out: it could loosen even that
  agent, or start MCP servers. `--pure` skips plugins in that config, but
  1.19.6 has a second loader that still runs the project's plugins, so read-only tasks are refused
  where there are any (`projectPlugins`).
- It can commit its own work, so the runner compares the worktree's HEAD with the base commit.
- The rules bind its file tools only. A shell command can still write anywhere, which is why edits
  need a worktree and the user's per-folder approval.

## Task lifecycle

`queued → running → succeeded | failed | cancelled`, then review: `pending → approved |
changes_requested | rejected`.

1. **Gate** (`prepare`): `cwd` defaults to Claude's current project; the folder must be in
   `allowed_folders` or inside Claude's current project; sandbox allowed for it; Codex usage
   above the floor.
2. **Brief**: preamble (rules, report format, `MEMORY:` convention) + shared memory + template +
   the task.
3. **Before running**: worktree created (isolation) or a snapshot commit stored under
   `refs/grayt-bridge/<id>` (rollback).
4. **After running**: worktree changes committed to `bridge/<id>`; images collected, renamed,
   resized and indexed; `MEMORY:` lines saved; task logged; notification written.
5. **Review**: Claude reads `bridge_result`, checks the diff/tests/images, records `bridge_review`
   (approval requires saying what was tested), or sends `bridge_followup`.

## Tools

| Tool | Purpose |
|---|---|
| `bridge_assign` | Start a coding task (effort, template, isolation, dry_run, sandbox, memory) |
| `bridge_image` | Generate images into the project (count, style, asset preset, variations, references, resize) |
| `bridge_followup` | Continue a finished task's Codex conversation |
| `bridge_status` / `bridge_wait` | Track tasks (wait up to 540 s per call) |
| `bridge_result` | Report, commands, changed files, git diff vs base, images, protected-path flags |
| `bridge_review` | Record Claude's verdict |
| `bridge_cancel` / `bridge_rollback` / `bridge_cleanup` | Stop, undo, remove worktree |
| `bridge_limits` / `bridge_usage` | Remaining allowance vs floor; token totals by task/effort |
| `bridge_templates` / `bridge_selftest` | Template list; setup check |
| `memory_read` / `memory_write` / `memory_delete` | Shared Claude/Codex notes |

## Safety model

- **Claude's current project.** The server asks Claude Code for its roots (`roots/list`) when a
  task starts and caches the answer until `notifications/roots/list_changed`, falling back to
  `CLAUDE_PROJECT_DIR`. A folder inside one of those roots is approved with a fixed rule
  (workspace-write at most, no network, no full access), unless `follow_claude_project` is false.
  The roots come from the client, never from tool arguments, so Claude cannot point Codex
  somewhere it is not already working. Drive roots and the home folder are excluded. This gives
  Codex no reach beyond what Claude Code already has in that folder, and it means the plugin works
  in any project with no install-time folder.
- **Approved folders, one-time grant.** The user lists extra folders in `~/.grayt-bridge/config.json`,
  by hand or with `folders.ps1` (needs a typed yes in an interactive terminal, so agents' non-interactive shells are refused).
  Tools can read but never change this file, so Claude cannot widen its own reach. No per-task
  prompts: tasks run non-interactively inside that boundary.
- **Sandbox per task.** `workspace-write` by default (writes only in the task folder, network off
  unless the folder entry says `"network": true`). `danger-full-access` is refused unless the
  folder entry has `"allow_full_access": true`.
- **Protected paths.** Globs told to Codex as off-limits, and checked after the run;
  `bridge_result` flags any change as `PROTECTED_PATHS_CHANGED`.
- **Rollback.** Snapshot (tracked + untracked files, respecting .gitignore) before each
  non-worktree task in a git repo. Rollback restores it and removes files the task added; it
  refuses when a later task touched the same repo unless forced.
- **Dry run.** Read-only planning pass.
- **Access control.** The MCP server speaks only over stdio to the Claude process that started
  it; there is no network listener. Only Claude sessions on this PC with the plugin enabled can
  submit tasks.

## Usage floor

`limits.js` reads the newest `rate_limits` snapshot from Codex's session logs (the same numbers
Codex's `/status` shows), taking the tightest window and treating a window whose reset time has
passed as fresh. New tasks are refused under `usage_floor_percent` (default 5) with the reset
time; queued tasks re-check before starting. Under `usage_warn_percent` (default 15) results
carry a warning. The snapshot refreshes whenever any Codex session (CLI or app) runs a turn; its
age is reported, and flagged as stale past `stale_usage_minutes` (default 180, 0 turns it off).

## User defaults

`max_effort` caps every task's effort (explicit, template or default); a lowered task keeps the
asked-for level in `effort_requested` and shows an `effort_note`. `default_sandbox` (read-only or
workspace-write, never full access) and `default_isolation` (none or worktree; worktree falls back
to none outside a git repo) apply only when Claude passes no value. `keep_task_days` (default 0,
off) prunes finished task records at startup and every 6 hours; a clean worktree is removed with
its record, a dirty one keeps the whole task, and branches are never deleted.

## Shared memory

Markdown notes, one file per key, readable and editable by people too:
`~/.grayt-bridge/memory/global/*.md` and `memory/projects/<repo-slug>/*.md` (worktrees share
their repo's notes). Injected into every brief (cap `memory.max_chars`, default 12000). Codex
contributes via `MEMORY:` lines (saved to `agent-learnings`); every task and review is appended
to `task-log`.

## Routing (in the bundled skill)

Codex: well-specified coding jobs, tests, refactors, parallel independent work, second-opinion
reviews, images. Claude: anything needing the conversation's context or the user's judgement,
tiny edits, secrets/production/publishing, and everything when Codex is under the floor.

## Development helpers (v0.2)

- **Auto test/lint.** `check_command` (per task, per folder or global) runs in the task folder
  after Codex finishes. On failure the runner resumes the same Codex session once
  (`check_retries`) with the failing output, then re-checks. The result is in `check`; a check
  that still fails sets `CHECK_FAILED` in `bridge_result`, it is never hidden.
- **Parallel subtasks.** `bridge_split` starts 2-8 worktree tasks from one commit, each told the
  other parts exist. `bridge_merge` merges their branches with `--no-ff` onto
  `bridge/merge-<group>` in a separate worktree, leaves conflicting branches out (listing the
  files), and runs the check on the merged result. The user's checkout is never touched.
- **Second opinion.** `bridge_second_opinion` sends Claude's diff (uncommitted, or since a base)
  to a read-only, high-effort review task. Claude reviewing Codex is the normal review step.
- **PR from a task.** `bridge_pr` pushes an approved task's branch (or a merged group's) and runs
  `gh pr create`. It refuses unless the review is approved and `user_approved` is true.
- **Estimates and approval gate.** Every task records Codex usage before/after. `bridge_estimate`
  gives median minutes, tokens and usage % from past tasks of the same effort (built-in guesses
  until there are 3). Tasks or splits over `approval_gate` (default: xhigh effort, >45 min or
  >10% usage) are refused unless `user_approved` is true.
- **Crash/timeout handling.** Timeouts, a stall watchdog (`stall_minutes` with no Codex output),
  and dead-runner detection all end as `failed` with the reason.
- **Dashboard.** `server/dashboard.js` writes `~/.grayt-bridge/dashboard.html` (tasks, usage
  gauge, image gallery, memory) after every task and on `bridge_dashboard`.
- **Installer.** `install.ps1` also registers the marketplace and installs/updates the plugin.

Tested offline by `test/features.js` with `test/fake-agent.js` standing in for the CLI.

## Roadmap

- Desktop toast notifications when tasks finish.
- Live usage refresh through Codex's app-server (`account/rateLimits/read`) instead of logs.
