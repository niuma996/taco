---
name: schedule-task
description: Use when creating, editing, running, or explaining scheduled tasks — cron digests, periodic checks, reminders, or recurring routines — with the jobs tools.
whenToUse: Covers jobs tools, cron and interval specs, session strategies, bot write limits, and job results.
runAs: inline
inlineOnly: true
metadata:
  version: "1.0.0"
---

# Scheduling Tasks

Use the `jobs*` tools to create and manage recurring tasks (and one-shot
"run once" tasks). Jobs are stored under `$TACO_HOME/jobs/<id>.json` and are
scoped to the session target that created them (a workspace, an IM
conversation, or a Bot) via `args.workspace` — the tool injects that field
automatically; never pass it yourself and do not try to create a job for a
different target from this session.

## Workflow

1. Call `jobsList` first to inspect existing jobs and avoid duplicates.
2. Clarify ambiguous schedule, timezone, or delivery expectations before
   creating (use `askUser` in interactive desktop sessions or plain text in
   IM — never inside an unattended scheduled fire). Confirm before deleting
   or overwriting an existing job unless the user explicitly asked for it.
3. Call `jobsCreate` (or `jobsGet` → merge → `jobsUpdate`).
4. Verify with `jobsGet` (confirm `enabled`, `schedule`, `next_run_at`, and
   `sessionStrategy`). An `enabled: true` job with no `next_run_at` signals
   an invalid or never-firing cron expression.
5. **Never call `jobsRunNow` unasked** on a newly created recurring or future
   one-shot job. Only call `jobsRunNow` when the user explicitly asks to test
   or run now, or for an immediate "run once, now" `max_runs: 1` task.

## Tools

| Tool | Purpose |
|---|---|
| `jobsList` | List jobs visible to this session (id, enabled, schedule, strategy). Use before creating to avoid duplicates. |
| `jobsGet` | Read one job by `id`: full record, `next_run_at`, and recent `history` (last 20 runs, each with status, error, `summary`, `workId`). |
| `jobsCreate` | Create a job. The daemon generates its `id`; the tool binds it to this session's target. |
| `jobsUpdate` | **Replace** an existing job by `id`. Fetch it with `jobsGet` first, change the fields you need, and pass the full job back — this is not a partial patch. Scope/workspace cannot change. |
| `jobsDelete` | Delete a user job by `id`. Built-in jobs cannot be deleted. |
| `jobsRunNow` | Force-fire a job immediately, outside its schedule. |

There is no `jobsHistory` tool: `jobsGet` returns the job's history.
Built-in jobs (`memory-dream` memory consolidation) are seeded by the app
and managed in Desktop → Schedules → Built-in / the Memory panel; they
cannot be created or deleted through these tools.

## Job shape

`jobsCreate` takes `{ job: {...} }`; `jobsUpdate` takes `{ job: { id, ...fullJob } }`.
Required fields:

- `name` — short display name.
- `command` — always `"agent.invoke"`.
- `args.prompt` — the task prompt the agent receives on every fire. Any
  shell-like step belongs here in plain language (e.g. run a search or a
  command); the agent chooses the right tool at fire time. There is no
  separate shell command field.
- `schedule` — either cron or interval:
  - `{ kind: "cron", expr: "M H * * *", tz?: "Asia/Shanghai" }` — standard
    **5-field** cron (`minute hour day-of-month month day-of-week`).
    Examples: `0 9 * * 1` (Mondays 09:00), `*/30 * * * *` (every 30 min),
    `0 18 * * 1-5` (weekdays 18:00). `tz` is optional; omit it to use the
    machine's local timezone. Use a valid 5-field expression — invalid or
    never-firing crons will not schedule.
  - `{ kind: "interval", ms: <integer> }` — fixed interval in milliseconds
    (1 to 2,147,483,647 ≈ 24.85 days). Prefer cron for calendar times and
    interval for simple "every N minutes/hours".
- `enabled` — `true` to arm the timer (or `false` to create paused).
- `run_on_startup` — `true` replays one missed fire (or runs once if it never
  ran) when the app starts; `false` skips catch-up.

Optional fields:

- `sessionStrategy` — `"pin"`, `"reuse"`, or `"new"` (see below). The tool
  fills the target-aware default if omitted.
- `max_runs` — cap on successful fires; reaching it disables the job and keeps
  its record/history. Failed fires do not count toward `max_runs`. Do **not**
  fake a one-shot with a long interval you intend to delete later:
  - **Future one-shot** ("remind me tomorrow at 15:00 once"): set the target
    `schedule` with `max_runs: 1`, `enabled: true`, and do **not** call
    `jobsRunNow`.
  - **Immediate one-shot** ("run this once, now"): create with `max_runs: 1`,
    then call `jobsRunNow`; it retires itself after one accepted fire.
- `max_consecutive_failures` — circuit breaker after consecutive failed fires
  (default 5; `0` disables the breaker). Any success resets the count.

## Session strategies

| Strategy | Target | Behavior |
|---|---|---|
| `pin` (default for workspace / Bot targets) | non-IM workspaces | First fire creates a dedicated persistent session `sched-pin-<jobId>` and stores `pinnedSessionId`; later fires reuse it, keeping context across runs. If the session is gone, a new one is created automatically. Use for recurring digests/checks that benefit from previous-run context and de-duplication. |
| `new` | non-IM workspaces only | Every fire creates a fresh `sched-<uuid>` session with no prior context. Use for independent, stateless runs. |
| `reuse` | IM conversations only (and required there) | Re-prompts the existing session bound to this IM conversation; the reply lands in that conversation. Fails if no session is routed yet. Selecting `new`/`pin` for an IM target is rejected. |

On an update, changing `sessionStrategy` clears the stored `pinnedSessionId`.

## Writing good prompts

The dispatcher wraps every fire in a hidden `<scheduled_job>` block telling
the agent it is an **unattended** trigger: do not call `askUser`, do not end
with follow-up confirmation questions, complete the work within scope, and
output a self-contained summary (state briefly if there is nothing to do).

- Be self-contained and explicit: include files/paths, what to check, and the
  output shape. `new` starts blank; `pin` keeps earlier runs; `reuse` appends
  to the IM conversation.
- Do not rely on interactive approval UI; avoid prompts that cannot finish
  without a human answer.
- Say where the result should go. For local/Bot jobs the final answer is
  recorded on the job's Work and session (it is not automatically posted to a
  chat). If the user wants proactive delivery, put the delivery step in the
  prompt (for example, a Bot with outbound channel allowlist may use
  `botSendToChannel`, or `botSendMessage` / `botSendToGroup` when applicable).
  For an IM `reuse` job, the reply is delivered into that IM conversation.

## Write permissions and bot policy

- A **Bot-target** job runs with origin `scheduled-job` (Work-tracked); the
  Bot's own `unattendedPolicy` governs mutations:
  - `read-only` (default): file/shell mutations are refused. Write the prompt
    to do read-only analysis and return findings/plans as text instead.
  - `queue-approval`: mutating actions go to the desktop approval queue and
    wait for the user to approve; do not assume they apply automatically.
  - `allow-scoped`: writes inside the Bot's workspace/associated directories
    proceed automatically; shell commands are still subject to command rules.
  - `fsTools` and `shell: deny` remain hard caps regardless of policy.
  - Group shared workspaces are injected only for group-chat turns, not for
    scheduled fires; target the Bot's own workspace/associated directories.
- An **IM-target** job follows the channel's IM workspace policy (`fsTools`,
  `shell`); a **local-workspace** job follows that workspace's normal tool
  and permission rules. If a scheduled task fails to write, first check the
  target's policy (Bot `unattendedPolicy`, IM policy, or workspace rules)
  rather than retrying blindly.

## Running and checking results

- `jobsRunNow` returns `status`:
  - `ok` — the fire was accepted; a `workId` may track the independent run
    (a self-targeted forced fire can still be running after this turn ends).
  - `skipped` — an overlapping fire currently holds the job lock (dropped,
    not queued).
  - `failed` — the invocation failed; `error` carries the reason.
- Each fire creates a **Work** record (`kind: "scheduled"`) shown in the
  desktop Work / background-activity overview; the job history entry carries
  its `workId`. Use `jobsGet` to see `status` (`running`/`ok`/`err`),
  timestamps, `error`, and `summary` for recent runs.
- In the desktop app, open **Schedules** (config modal or sidebar Dock):
  **Current target** shows this target's jobs plus global built-ins,
  **Target only** shows target-specific jobs, and **Built-in** shows
  `memory-dream`; **Machine overview** (also linked from the top-bar
  background-activity popover) filters by workspace/IM/Bot/built-in and
  status. The detail pane shows recent runs, next run, Work results, and a
  link to the pinned session.
- Auto-disabled jobs distinguish the failure breaker ("re-enable and reset
  failure count") from reaching `max_runs` ("raise run limit"). Re-enabling
  via `jobsUpdate` with `enabled: true` clears the breaker and failure
  reason; `run_count` is not reset — raise `max_runs` to grant more runs.

## Troubleshooting checklist

- Job not firing: confirm `enabled: true`, a valid 5-field cron (with `tz` if
  specified), and a non-empty `next_run_at`; inspect `jobsGet` history for
  breaker stops or `max_runs` retirement.
- IM job error about `reuse`: confirm the IM conversation has a routed session;
  IM targets cannot use `new` or `pin`.
- Bot job writes refused: check the Bot's `unattendedPolicy` and
  `fsTools`/`shell` caps (see Write permissions above).
- Result not visible: inspect `jobsGet` (`history[].workId`), the job's
  session, and Desktop Work / Schedules detail; local/Bot outputs stay there
  unless the prompt includes a delivery step (see Writing good prompts above).
