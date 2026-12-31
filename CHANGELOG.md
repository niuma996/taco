# Changelog

All notable changes to Taco are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
starting with `v0.1.0` (the first open-source release).

## [Unreleased]

## [0.5.8] — 2026-12-31

This release gives bot groups structured handoffs and mid-turn updates, makes
bot activity easier to inspect, and adds failed-turn retry and faster work
queue reads to the desktop.

### Added

- Bot group handoffs use the `groupHandoff` tool; new group messages reach
  running bot turns mid-flight, and group prompts label each speaker's role
  and trust. — `protocol` + `sidecar` + `desktop`
- Bot views add a Group Chats tab with a session switcher; group, scheduled,
  and peer-bot sessions open as read-only traces, and stored envelopes render
  as readable messages. — `desktop` + `sidecar`
- Retry a failed or aborted turn from the message action bar, including its
  prompt, attachments, and quotes. — `desktop`
- Cmd/Ctrl+Shift+J jumps to the next session waiting for input or approval.
  — `desktop`
- `taco protocol schema` prints or writes a deterministic JSON Schema of the
  RPC and push contract. — `cli` + `protocol`

### Changed

- Bot turns wait for in-flight session compaction to settle before starting.
  — `sidecar`
- Desktop loads config, bot config, and file drawer on demand, and ships a
  curated syntax grammar set. — `desktop`
- Work snapshots are cached with a child-session index. — `sidecar`

### Fixed

- Atomic writes fsync before rename and keep rolling backups; daemon shutdown
  (including upgrade restarts) drains pending writes and caps teardown at 10
  seconds. — `sidecar`
- Unix runtime directories stay owner-only (0700). —
  `sidecar` + `cli` + `desktop`
- IM routes keep group chat type instead of downgrading to single, and corrupt
  policy files never resurrect revoked grants. — `sidecar`

### Breaking changes

- Bot group handoffs use `groupHandoff`: `@handle` mentions in a bot's reply
  no longer wake other bots, and bots cannot broadcast to `@all`; custom
  prompts should point bots at the tool. — `sidecar` + `desktop`

### Upgrade notes

- Wire protocol stays `3.0` (compatible with `0.5.7`); new bot-group fields
  and the `groupHandoff` tool are additive. — `all`

## [0.5.7] — 2026-12-30

This release lets you fork a session from any message, adds keyboard shortcuts
and dialog safeguards to the desktop, and speeds up sidecar startup and session
reads.

### Added

- Fork a session from a message: the message menu creates an independent session
  branched at that message in local workspaces and worktrees and pre-fills the
  composer with the original input, quotes, and attachments. — `protocol` +
  `sidecar` + `desktop`
- Desktop keyboard shortcuts: Cmd/Ctrl+N new session, Cmd/Ctrl+B toggle
  sidebar, Cmd/Ctrl+K search, double-Esc stop the running turn. — `desktop`
- Model menu keyboard navigation (arrow keys, Home/End, Enter). — `desktop`
- Closing a modal with unsaved edits asks before discarding them; work-queue
  pending approvals jump to their source session. — `desktop`
- Frameless and inline tool card presentations with a unified code-block
  header, and agent runtime badges. — `desktop`

### Changed

- Sidecar startup and session reads are faster: Git and sandbox probes no
  longer block startup or repeat without a repository change, session snapshots
  avoid copying large transcripts, and WeChat quoted replies look up a persisted
  index. — `sidecar`
- Wire protocol stays `3.0` (compatible with `0.5.6`); `session.fork` and the
  optional `name` on `attachment.stage` are additive. — `all`

### Fixed

- The desktop re-attaches the selected session after the sidecar restarts
  instead of leaving it detached; composer status notices stand out from the
  chat behind them. — `desktop`

## [0.5.6] — 2026-12-28

This release lets workspaces and IM sessions dispatch to bots and bot groups,
recovers WeChat quoted replies and expired logins, and keeps session event
streams consistent across restarts.

### Added

- Bot and group dispatch from workspaces and channels: workspace and IM session
  agents can list active bots and groups, send them tasks, and receive a
  consolidated reply when done; external IM group chats omit group history and
  work tools and redact peer details. — `sidecar`

### Changed

- Oversized tool output spills in full to the session's `tool-output` folder so
  the model can read or grep omitted parts. — `sidecar`
- Context compaction counts CJK text accurately. — `sidecar`
- IM askUser prompts follow the UI locale and include the assistant message. —
  `sidecar`
- Upgraded `@taco-ai/pi-harness` 0.5.0, Tauri 2.13, wechatbot 2.4.0, and other
  dependencies. — `sidecar` + `all`

### Fixed

- WeChat quoted replies recover quoted text from the SDK cache or a persisted
  recent-message index, including partial quotes. — `sidecar`
- Expired WeChat logins return to unbound instead of retrying the expired token.
  — `sidecar`
- Session event streams heal gapped or corrupt push tails, hydrate before live
  pushes, and reset cleanly when the cursor is ahead. — `sidecar`

### Upgrade notes

- Wire protocol stays `3.0` (compatible with `0.5.5`); `session.event` replay
  returns `resetRequired: true` when `afterSeq > lastSeq`. — `all`
- The WeChat channel declares `@wechatbot/wechatbot` 2.4.0; update a
  hand-installed vendor copy. — `sidecar`

## [0.5.5] — 2026-12-26

This release reworks scheduled tasks around their execution target, with a
structured editor, live next-run times, and a schedule skill for the agent.

### Added

- Target-scoped schedules: schedules live in the Configuration Center, bound to
  a workspace, IM conversation, or bot; the machine overview filters by target
  and status and supports disable, delete, and locate. — `desktop` + `sidecar`
- Structured schedule editor: create and edit jobs with a form for the prompt,
  cron or fixed interval, session strategy, and advanced options, with no raw
  JSON. — `desktop` + `sidecar` + `protocol`
- Built-in memory-dream schedule: view and edit its schedule, DreamOptions, and
  enabled state in place, with a link to the memory panel. — `desktop` +
  `sidecar` + `protocol`
- Next-run times and job details: jobs report the next fire time from running
  timers; details show recent runs, Work results, and a session shortcut. —
  `desktop` + `sidecar` + `protocol`
- Schedule-task skill: the agent can create and manage scheduled tasks with the
  `jobs*` tools. — `sidecar`

### Changed

- Auto-disabled jobs: failure-breaker stops and reached run limits are
  distinguished, each with its own resume action. — `desktop`

### Fixed

- Bot session jobs: jobs created in a bot workspace belong to `bot://<id>`, so
  the bot can see and manage its own jobs. — `sidecar`
- Long fixed intervals: very long fixed intervals now wait as scheduled instead
  of firing immediately. — `desktop` + `sidecar` + `protocol`

### Upgrade notes

- Wire protocol stays `3.0` (compatible with `0.5.4`); `jobs.*` responses
  include live `next_run_at`. — `all`

## [0.5.4] — 2026-12-25

This release adds answering askUser prompts over IM, a session checkpoint panel,
unified workspace / IM / bot navigation, governed bot collaboration, and provider
model discovery.

### Added

- IM answers for askUser prompts: reply with an option label/number or free text
  instead of starting a new turn; accepted answers emit `session.event`
  `ask_user_answer`. — `sidecar` + `desktop` + `protocol`
- Session checkpoints: a right-panel timeline with per-file restore results,
  jump-to-message, confirmation, and inline undo. — `desktop`
- Unified navigation and bot DM activity: one flow across workspace / IM / bot;
  bot mode opens the bot with the most recent main-DM activity. — `desktop` +
  `sidecar` + `protocol`
- Governed bot collaboration: bot groups can share a workspace; external IM
  messages run read-only unless the group enables external auto-writes; bot
  creation configures fs tools, shell, subagents, and unattended policy. —
  `desktop` + `sidecar` + `protocol`
- Provider model discovery and key clearing: new Kimi For Coding and Xiaomi
  (MiMo) providers, Gemini model discovery, and a confirmed clear-key action. —
  `desktop` + `sidecar`

### Changed

- Schedules and bot jobs share schedule state and filter controls across settings
  and bot drawers. — `desktop`
- The Configuration Center opens on Models by default without scope banners. —
  `desktop`
- Built-in agent prompts and bot template guidance were tightened; ACP/MCP SDKs,
  React Query, `tar`, and `yaml` were upgraded. — `sidecar` + `all`

### Upgrade notes

- Wire protocol stays `3.0` (compatible with `0.5.3`); additive fields:
  `session.submitAnswers` `freeText`, `session.event` `ask_user_answer`,
  `bots.list` `dmActivityByBotId`, and bot group `allowExternalWrites` /
  `externallyInfluenced`. — `all`
- New General Assistant and Engineer bots default to `allow-scoped` unattended
  policy; other templates stay read-only. — `sidecar` + `desktop`
- External IM messages in bot groups run read-only unless the group enables
  "Allow external sources to auto-write". — `sidecar` + `desktop`
- Built-in Copy Editor template id changed from `editor` to `copy-editor`;
  colliding user templates are renamed with a `-user` suffix. — `sidecar`

## [0.5.3] — 2026-12-23

This release introduces OS-level command sandboxing, adds associated-directory
switching and git line stats to the files drawer, and improves streaming
performance and compaction reliability.

### Added

- OS command sandbox: shell commands run inside Seatbelt (macOS), bubblewrap
  (Linux), or a basic restricted-token helper (Windows), with filesystem write
  bounds, credential and config-hook protection, network on/off, toolchain
  cache access, one-time unsandboxed retry approval, IM network policy and
  `requireSandbox`, and Settings → Permissions controls. — `desktop` +
  `sidecar` + `protocol`
- Associated roots and git line stats: the files drawer can switch between
  primary and associated roots and shows added/deleted line counts. —
  `desktop` + `sidecar` + `protocol`

### Changed

- Desktop rendering: memoized streaming Markdown blocks, deferred code
  highlighting, and fewer redundant topbar/subagent re-renders. — `desktop`
- Model budgets and prompts: custom models default to a 256k context window
  when unset with bounded inherited output caps; leaner channel/scheduled
  prompts with per-turn IM reply guidance; consistent disambiguation of
  duplicate workspace names. — `sidecar` + `desktop` + `protocol`

### Fixed

- Compaction lifecycle: serializes run-internal compaction, emits `silent` on
  normal non-committed ends instead of false failure toasts, and resets tracked
  token usage on commit. — `sidecar` + `protocol` + `desktop`
- Desktop polish: group composer draft flash, same-batch subagent avatar color
  collisions, and keyboard focus visibility in collapsed sidebar groups. —
  `desktop`

### Upgrade notes

- Sandbox is enabled by default: macOS works out of the box; Linux needs
  `bubblewrap` (otherwise local commands run unsandboxed with a Settings guide,
  and IM policies with `requireSandbox: true` refuse shell execution); Windows
  provides basic isolation only. — `sidecar` + `desktop`
- Custom models without explicit `contextWindow` now default to `256000`
  instead of `128000`. — `sidecar`
- Wire protocol remains `3.0` (compatible with `0.5.2`); additive fields:
  `sandboxBypass` permission kind, `silent` on `session.compaction.finished`,
  and `sandbox` on IM policy. — `all`

## [0.5.2] — 2026-12-21

This release adds legacy SSE transport for MCP servers and a richer subagent
panel, and improves streaming, compaction, Claude Code subagents, Windows
command detection, and desktop settings writes.

### Added

- Legacy SSE MCP servers: MCP servers can now use the `sse` transport alongside
  `stdio` and Streamable HTTP, and ACP sessions accept SSE servers. —
  `desktop` + `sidecar` + `protocol` + `acp`
- Richer subagent panel: cards show an avatar, status, and elapsed run time,
  group earlier runs, keep timing across reloads and continuation, load long
  transcripts in a window, and collapse while reading details. — `desktop` +
  `sidecar` + `protocol`

### Changed

- Streaming updates: text deltas and subagent list updates no longer rescan the
  whole transcript. — `desktop` + `sidecar`
- Context compaction: automatic compaction completes when reported usage
  outpaces local estimates, and long CJK tool output is capped by token weight
  without splitting emoji. — `sidecar`
- Agent runtime: bundled Pi moves to `1.10.0` with `@taco-ai/pi-harness`
  `0.4.1`. — `sidecar`

### Fixed

- Claude Code subagents: reaching the turn limit returns the partial answer
  without hiding streaming errors, and the child knows its turn budget up
  front. — `sidecar`
- Windows command detection: command lookups honor `PATHEXT` and skip
  directories. — `sidecar`
- Desktop settings writes: `desktop.json` is written atomically. — `desktop`

### Upgrade notes

- Wire protocol remains `3.0` (compatible with `0.5.1`); subagent push events
  add `startedAt` and `settledAt` timing fields. — `all`

## [0.5.1] — 2026-12-16

This release adds model-reviewed automatic command approvals, full-access mode,
dedicated decision providers, and Windows permission rule improvements, plus
fixes for context compaction and subagent error reporting.

### Added

- Model-reviewed auto approvals and full access: `auto` mode now uses a
  decision model (`commandPermissions.decisionModel` → auxiliary → session →
  default model) to approve safe commands and ask on uncertain ones. The new
  `full` mode allows everything except your denylist (privilege escalation
  stays blocked); both are configured in desktop settings. — `sidecar` +
  `desktop` + `protocol`
- Dedicated decision providers: supports decision models from TypeSafe,
  Cloudflare Workers AI, Baseten, and Vercel AI Gateway, configured in Settings
  → Permissions (existing chat providers reuse their API key). — `desktop` +
  `sidecar`
- Windows permission rules: checks commands inside `cmd /c "…"` wrappers, and
  lets bare rules like `mycli *` match `.exe` / `.cmd` / `.bat` / `.ps1`
  variants for both allow and deny lists. — `sidecar`

### Fixed

- Context compaction: recovers replies and Work results when compaction
  finishes at the end of a turn, and skips empty automatic or pinned
  compactions. — `sidecar`
- Claude Code subagents: surfaces real API and compaction errors from the CLI
  instead of a generic non-zero exit message, and shows live compaction
  progress in the tool card. — `sidecar`
- IM notices and message guide: redacts local paths and credentials in
  background Work failure notices; the desktop message guide indexes the
  loaded window and keeps its hover preview open. — `sidecar` + `desktop`

### Upgrade notes

- Wire protocol remains `3.0` (compatible with `0.5.0`). `full` mode and
  `decisionModel` are desktop-only settings and cannot be enabled by agents or
  IM policies. — `all`

## [0.5.0] — 2026-12-15

This release moves the sidecar wire to JSON-RPC 2.0 (protocol 3.0), adds
first-class bots, bot groups, workspace delegation, and a bidirectional IM
channel bridge, and brings an ACP editor bridge plus a redesigned desktop
workbench. It also drops support for older on-disk formats and renames a few
settings before they take effect.

### Added

- First-class bots and bot groups (`bot://`): named bots own isolated
  workspaces, `AGENTS.md` personas, avatars, reusable templates (including
  bundled `defaultJobs`), and proactive onboarding; group chats support
  `@mention` routing, relay cutoffs, quoted messages, and file attachments. —
  `desktop` + `sidecar` + `protocol`
- Managed workspace delegation (`botDelegateToWorkspace`): bots delegate tasks
  into authorized project workspaces with optional Git worktree isolation and
  Work ledger tracking (`WorkKind = "delegation"`). — `sidecar` + `protocol` +
  `desktop`
- Bidirectional IM channel bridge (`botChannels.*`): route external channels or
  chats to bots and groups with work queued per target, peer allowlists,
  echo-loop protection, rate limiting, and allowlisted outbound channel tools
  (`botListChannelTargets` / `botSendToChannel`). — `sidecar` + `desktop` +
  `protocol`
- A right-side bot and group configuration drawer: inspect policies, manage bot
  scheduled jobs inline, follow live member avatars and state, and jump between
  group members and IM bindings without leaving the chat. — `desktop` +
  `sidecar`
- ACP editor bridge (`taco acp`): expose the live daemon to ACP-compatible
  editors over stdio with session-scoped MCP servers; the bridge ships as the
  new `@taco-ai/acp` package. — `cli` + `sidecar` + `acp`
- External ACP agents as subagents: configure an ACP-compatible executable with
  command, args, env, cwd, model, and a permission profile (`read-only` /
  `workspace-write` / `danger-full-access`), with workspace-fenced file access,
  MCP forwarding, and native session resume. — `desktop` + `sidecar` +
  `protocol`
- A redesigned desktop workbench: the shell switches between Workspaces,
  Channels, and Bots; configuration lives in a unified modal with layer-aware
  agent, skill, and memory views, and workspace removal, association, and
  worktree management use dedicated dialogs. — `desktop`

### Breaking changes

- Sidecar protocol major bumped from `2.33` to `3.0`: clients advertising
  protocol major `2` are rejected at `initialize` with `incompatible_protocol`;
  upgrade the desktop app, CLI, and sidecar together. The envelope is JSON-RPC
  2.0, and wire cleanup removes legacy 2.x aliases, capability projections, and
  the `session.detached` push. Enum extensions: `PermissionRequestKind` adds
  `"unattendedWrite"`, `CommandPermissionDenialReason` adds `"unattended_bot"`,
  and `WorkKind` adds `"delegation"`. — `sidecar` + `protocol`
- Unattended bot turns default to `read-only`: bot group chats, scheduled jobs,
  IM-bridged turns, and workspace delegations refuse file mutations, shell
  writes, out-of-root shell reads, `planEnter`, `publishArtifact`, and mutating
  bot/extension tools. Set `toolsPolicy.unattendedPolicy` to `"queue-approval"`
  or `"allow-scoped"` in the bot profile to restore writes. — `sidecar` +
  `desktop`
- Extensions no longer set their own source: `WorkspaceContribution.source` is
  gone, and the host assigns the source now. Stop setting the field, and rebuild
  an extension that still sends it. — `extension-api`
- Older saved state is no longer migrated: a work snapshot written before 2.11
  is not adopted or merged into the current id; a session file written before
  Pi 0.85 that has not been opened no longer reports whether it was a subagent
  or which session it belonged to and may show up in the normal session list;
  an IM policy whose `version` is missing or below 2 is not loaded and commands
  fall back to asking; `binding.executionCwd` and `perChatScratch` on a channel
  binding are dropped and the working directory falls back to the default. Old
  files stay on disk; re-save a policy or association to replace it. —
  `sidecar`
- Older memory and catalog files are ignored: a memory topic file without
  `topicCodec: 1` is skipped, and topic ids are no longer matched without their
  underscores; a `workspace-associations.json` that is not version 4 is ignored
  until you move it aside and re-add the directories; a task list file without
  `schemaVersion` is not loaded (`schemaVersion: 1` still loads); a checkpoint
  index stored as a plain JSON array is not loaded. — `sidecar`
- Config fields renamed: move `anthropicApiKey` and `openaiApiKey` under
  `apiKeys`, and rename `commandPermissions.rules` to
  `commandPermissions.allow`. The old fields stay in the file but are no longer
  applied. — `sidecar`
- Unsupported scheduled jobs no longer start: a job whose command is not
  `agent.invoke`, and a job on an IM workspace whose session strategy is set to
  something other than `reuse`, are not started. Built-in jobs still run. The
  job file is kept and still listed, so you can edit or delete it. — `sidecar`
- A bot avatar cannot be an emoji or a short word: saving a bot with one is
  rejected. Existing bots still load and show the first character of their
  name, and saving any other profile field fails until you clear the avatar or
  pick a new one. — `desktop` + `sidecar`
- Desktop legacy fallbacks are gone: a failed subagent run from an older version
  recorded only as `[subagent session: …]` in result text no longer appears in
  the subagent list, and a directory artifact with a preview path but no HTML
  entry is no longer shown as an HTML directory. — `desktop`

### Upgrade notes

- Upgrade the desktop app, CLI, and sidecar together (protocol 3.0). Clients on
  protocol 2.x are rejected at handshake. The desktop replaces an outdated
  daemon on its own; if you registered the daemon as a system service with
  `taco install`, upgrade it with `taco upgrade` or restart it. — `all`
- Unattended bot turns default to `read-only`; set
  `toolsPolicy.unattendedPolicy` to `"queue-approval"` or `"allow-scoped"` in
  the bot profile to restore writes. — `sidecar` + `desktop`
- `@taco-ai/acp` is a new package published alongside `@taco-ai/sidecar` at
  `0.5.0`; `taco acp` is available from the updated CLI. — `cli` + `acp`

## [0.4.9] — 2026-12-05

This release renders artifacts inline in the conversation, gives the plan
approval card a full set of exits, and ships a broader set of built-in
subagents and skills.

### Added

- Artifacts render inline in the conversation: an artifact card can now show a
  single-file HTML page, an HTML directory, Markdown, an image, or a CSV table
  without leaving the chat. HTML renders in a sandboxed frame with its own
  scripts and relative CSS / JS / ES modules intact, and the preview dialog
  offers "Rendered / Source", "Open in browser", and — for directories — a file
  list. — `desktop` + `sidecar` + `protocol`
- The plan approval card shows the plan itself: exiting plan mode now snapshots
  `.taco/plans/<slug>.md` and attaches it to the card, so you can read the plan
  before you decide. The card also offers a "Cancel" option that discards the
  plan and leaves plan mode, the plan-mode indicator in the header can be
  dismissed at any time, and the card is now translated into English and
  Chinese. — `desktop` + `sidecar` + `protocol`
- A built-in `implementer` subagent and four new built-in skills: the built-in
  catalog can now edit code, not just read it, and the new `systematic-debug`,
  `plan-work`, `ship`, and `create-agent` skills cover a full
  debug-to-delivery workflow. — `sidecar`
- A custom Anthropic gateway can be configured from the desktop app: the
  provider settings gained an "Anthropic compatibility" group for adaptive
  thinking, empty thinking signatures, and disabling thinking. — `desktop`
- Interactive HTML deliverables can be staged outside your repository: the
  agent can write a report into a private per-session staging directory
  instead of your working tree, and plan mode allows writing there too. —
  `sidecar`

### Changed

- Compaction summarizes faster and truer: Taco now summarizes a conversation
  itself — tool results are trimmed, long conversations are summarized in
  parallel chunks, the summary follows the language you are speaking in, and
  the reported token usage is more accurate. A manual compaction is allowed 90
  seconds instead of 30, and an expired skill body is reduced to a one-line
  reload hint. — `sidecar`
- The model picker behaves better near the edges: the dropdown is no longer
  clipped by the panel around it, flips away from the window edge, and returns
  focus to the button when it closes. — `desktop`

### Fixed

- Manual compaction no longer fails with "nothing to compact": the amount kept
  is now measured from the content that can actually be compacted rather than
  from provider-reported usage. — `sidecar`
- Claude Code and Codex subagents can work in a subdirectory: a custom subagent
  could only run when its directory was exactly the granted root; any
  subdirectory of that root now works. — `sidecar`
- Read-only git checks no longer ask for approval in ask mode: commands like
  `git --no-pager log`, `diff`, `show`, and `status` are let through without a
  prompt. — `sidecar`

### Breaking changes

- Wire protocol 2.32 → 2.33: a 2.33 client refuses any daemon below 2.33 at
  handshake. 2.33 adds `session.exitPlan`, the RPC behind the manual plan mode
  exit, and the `htmlEntry` / `previewRoute` fields on artifacts. — `sidecar` + `desktop`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.33). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install`, upgrade it with `taco upgrade` or restart
  it — otherwise the desktop refuses the connection.

## [0.4.8] — 2026-12-04

This release lets an associated directory share its agents and skills, and lets
a custom Anthropic gateway declare what it accepts.

### Added

- An associated directory can share its agents and skills: two switches per
  directory in the associated-directories dialog; turn on "Allow agents" or
  "Allow skills" and that directory's `.taco/agents` / `.taco/skills` join the
  workspace as a configuration layer. — `desktop` + `sidecar`
- A custom Anthropic gateway can declare what it accepts: the new
  `anthropicCompatibility` field on a custom provider (and per model)
  declares adaptive thinking, empty thinking signatures, and whether
  `thinking.type: "disabled"` may be sent. — `sidecar` + `protocol`

### Changed

- The daemon starts serving sooner: the socket binds before the slow
  subsystems, so a slow IM channel no longer holds up desktop startup. —
  `sidecar`

### Fixed

- A channel-directory association can be saved again: the desktop offered
  "This channel directory" as the scope, but the daemon refused it, so saving
  always failed. — `desktop` + `sidecar`

### Breaking changes

- Wire protocol 2.30 → 2.32: a 2.32 client refuses any daemon below 2.32 at
  handshake. 2.31 adds per-directory grants on associated directories and
  `skills.write` / `skills.delete`; 2.32 adds `anthropicCompatibility` on
  custom providers. — `sidecar` + `desktop`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.32). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install`, upgrade it with `taco upgrade` or restart
  it — otherwise the desktop refuses the connection.

## [0.4.7] — 2026-12-02

This release makes the assistant aware of where it is and who it is talking to,
lets a chat read files without writing them, and caps how long delivered files
stay on disk.

### Added

- Delivered files age out on their own: a new `artifactRetentionDays` setting
  (default 60 days) bounds how long published snapshots and the files a chat
  handed you stay on disk; cleanup runs when the daemon starts and every 24
  hours after that, and it skips running turns, unpublished drafts and the
  copies you saved elsewhere. — `sidecar` + `all`
- A chat can read files without writing them: the file-tools policy gains a
  read-only choice, so a group chat can look at a document and hand you an
  answer without gaining the right to change your files; the desktop policy
  dialog offers it as "Read-only". — `desktop` + `sidecar`
- Group chats are labelled as group chats: a conversation now carries whether
  it is one-to-one or a group from the channel all the way to the desktop, so
  the sidebar, the channel list and the chat header show a "Group" badge
  instead of passing a group chat off as a private one. — `desktop` + `sidecar`
- The assistant knows where it is: the model is told which chat it is
  answering, whether that chat is a group, the local time with its timezone,
  and when each message was actually sent. — `sidecar` + `all`

### Changed

- The MCP list stops showing problems that are already gone: a check started
  before a restart no longer paints the list red when its late answer arrives,
  and the list re-checks the restarted service on its own. — `desktop`
- A stopped turn no longer takes back a queued file: interrupting a turn stops
  new files from being registered for delivery, but a file already queued for
  the chat still goes out. — `sidecar` + `all`
- Channel warnings say what they apply to: the artifact prerequisite warning
  now names the scope it changes and offers a button for each missing
  prerequisite. — `desktop`

### Fixed

- The memory file stays editable: MEMORY.md can be opened, edited and saved
  even when the workspace has no memory topics yet. — `desktop`

### Breaking changes

- The sidecar protocol is now 2.30: 2.30 adds the `artifactRetentionDays`
  global setting and reports `invalid_params` when a published folder is read
  as a file; a 2.29 daemon has neither, so the desktop and the sidecar have to
  be upgraded together. — `protocol`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.30). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install` and run the npm packages separately,
  upgrade it with `taco upgrade` or restart it — otherwise the desktop refuses
  the connection.
- Raising `artifactRetentionDays` does not bring back files that the previous
  seven-day policy already deleted.

## [0.4.6] — 2026-12-01

This release lets the assistant hand you a finished file, delivers that file
straight to the IM chat it came from, and lets a plugin bring its own chat
channel.

### Added

- The assistant can hand you a file: a finished file or folder can be published
  as a deliverable; in the desktop it shows up as a card with a preview, and you
  can open or save it from there. — `desktop` + `sidecar`
- Channels can send files back to you: every channel gets a "Send artifact
  attachments" switch; once the channel's policy allows file tools and works in
  a per-chat directory, a published artifact is attached to the original chat,
  and the card tells you whether the attachment actually went out — a platform
  that refuses the file says why instead of leaving the attachment unaccounted
  for. — `desktop` + `sidecar`
- Plugins can bring their own chat channel: a plugin can register an IM channel
  type, and the channel's name, capabilities and credential form come from the
  plugin instead of being hardcoded, so the desktop adapts to it. —
  `sidecar` + `all`

### Fixed

- A long answer no longer looks like a hang: the desktop stops counting down
  the request timeout once the daemon starts streaming, and still gives up on a
  daemon that never answers. — `desktop`
- Stale banners clear themselves: the "conversation synchronization is
  incomplete" banner goes away once the chat catches up, and the "an input was
  not sent" banner can be dismissed. — `desktop`
- The session list comes back after a reconnect: reconnecting no longer leaves
  the sidebar empty. — `desktop`
- A slow machine no longer fails to start: the desktop waits longer for the
  daemon launcher, and a development checkout gets a longer window for its cold
  start, so the daemon comes up instead of timing out. — `desktop` + `cli`

### Breaking changes

- The sidecar protocol is now 2.29: 2.29 adds `artifact.inspect` and
  `artifact.read`, `channels.setArtifactDelivery`, the channel-type fields
  behind the new credential form, and a free-form credential payload on
  `channels.bind`; a 2.28 daemon has none of them, so the desktop and the
  sidecar have to be upgraded together. — `protocol`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.29). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install` and run the npm packages separately,
  upgrade it with `taco upgrade` or restart it — otherwise the desktop refuses
  the connection.

## [0.4.5] — 2026-11-30

This release adds quoting inside a chat, lets you pick what the app opens on
startup, and opens the extension API to the public.

### Added

- You can quote a message inside a chat: pick "Quote message" on any message
  and the quoted text — or a quoted image, file, voice, or video — travels
  with your next message as an ordered segment; you can jump back to the
  original from the quote, and the quote survives an abort, a queued message, a
  reload, a saved draft, and a worktree handover. — `desktop` + `sidecar`
- The startup view is yours to choose: a new "On startup" preference in
  Appearance opens the app on either the workspace list or the channel list;
  when no channel is bound yet, the workspace list opens instead of an empty
  one. — `desktop`
- Extensions have a public API: the built-in extensions move into their own
  package and `@taco-ai/extension-api` is published to npm, so a third-party
  extension can be written, packaged, installed, and activated inside a
  published sidecar. — `sidecar` + `all`
- Plugins explain what is pending: a plugin that fails to load now says why,
  and the Plugins page counts the saved changes that need a restart and lists
  them next to the restart action; a plugin's switch can also be flipped for
  the next task without restarting the service, while a running task keeps the
  setting it started with. — `desktop` + `sidecar`
- Files the desktop cannot preview open in the default app: PDFs and other
  unsupported files hand over to your system's default application. —
  `desktop`

### Changed

- Quotes from IM channels arrive intact: an empty WeChat reference falls back
  to the most recent message instead of dropping the quote, and quoted
  attachments are correlated with the message they belong to. — `sidecar`
- The desktop refreshes from one place: module-level event emitters are
  replaced by react-query invalidation, so panes update from a single source
  of truth. — `desktop`
- Prompts carry fewer tokens: tool descriptions are tightened, the XML tag
  primitives are unified, overlay compression policies are aligned, and
  trailing messages are coalesced. — `sidecar`

### Fixed

- An extension only reaches the workspace that owns it: file access from an
  extension is scoped to the workspace it was activated for. — `sidecar`
- A failed cold start offers a retry: when the initial session list cannot be
  loaded, the workspace shows a retry instead of spinning forever. — `desktop`
- A workspace that fails to open rolls back cleanly: the factory no longer
  leaves half-built state behind when a workspace cannot be created. —
  `sidecar`
- Extension diagnostics stay with their extension: activation diagnostics are
  attributed to the extension that produced them. — `sidecar`

### Breaking changes

- The sidecar protocol is now 2.28. 2.27 projects ordered quote segments for
  user messages, and 2.28 accepts structured `quotes` on `session.prompt`,
  `session.steer`, and `session.followUp` and reports the role and message id
  of a quoted message; the desktop and the sidecar have to be upgraded
  together. — `protocol`
- The typed RPC facade in `@taco-ai/shared` takes params objects: every client
  method is generated from the protocol contract and takes a single params
  object instead of positional arguments, so
  `sessionCancelQueued(workspace, sessionId, entryId)` becomes
  `sessionCancelQueued({ workspace, sessionId, entryId })`; `sessionPrompt`,
  `sessionSteer`, and `sessionFollowUp` use the same object shape. This landed
  in 0.4.2 and is called out here for anyone moving from 0.4.1 or earlier. —
  `shared`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.28). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install` and run the npm packages separately,
  upgrade it with `taco upgrade` or restart it — otherwise the desktop refuses
  the connection.

## [0.4.4] — 2026-11-26

This release brings Git worktrees into the product, lets you rename the
assistant, and takes some waiting out of the cold start.

### Added

- Worktrees are managed from the desktop: a new Worktrees dialog lists the
  worktrees of a repository, creates one from a base branch, removes it, and
  switches the main working directory between them; removing a worktree keeps
  its branch and session history, and a record whose checkout is gone can be
  cleared on its own. — `sidecar` + `desktop`
- The agent can hand work over to a worktree: the agent opens a worktree and
  moves the current work into it, and the desktop follows the handover. —
  `sidecar` + `desktop`
- The assistant can be renamed: a `productName` field in `$TACO_HOME/taco.json`
  replaces the name the assistant uses for itself; the agent cannot change it
  on its own. — `sidecar`
- Queued steering messages can be sent as one batch: messages queued while the
  assistant is running are sent together, and they can also interrupt the
  running turn and go out immediately. — `desktop`
- Deleting a chat is protected: a chat that is running a turn cannot be deleted
  and the menu explains why; deleting the chat you are looking at lands you on
  the new-chat view. — `desktop`

### Changed

- The cold start is faster: the session metadata index is persisted per
  workspace, so the daemon no longer rescans every session file on each start,
  and the desktop reads its workspace configuration in a single round trip. —
  `sidecar` + `desktop`
- The sidebar lists 10 sessions per group by default. — `protocol` + `desktop`
- Command approval covers more read-only commands: automatic approval accepts
  safe path patterns such as `wc -l src/*.ts`, and the permissions settings
  spell out what manual and automatic approval each cover. — `sidecar` +
  `desktop`

### Fixed

- grep and glob validate their search paths: a path outside the workspace is
  refused, and grep accepts a single file as its target. — `sidecar`
- The desktop no longer shows an empty session list while it loads. — `desktop`
- Updating the desktop restarts it cleanly. — `desktop`
- Malformed configuration reports what is wrong. — `sidecar`
- Worktree changes are serialized and recoverable: concurrent changes in
  different processes no longer overlap, an interrupted removal recovers, and
  ownership is reconciled. — `sidecar` + `desktop`

### Breaking changes

- The sidecar protocol is now 2.26. 2.22 adds the worktree methods and 2.26
  the `productName` field, which a 2.21 daemon silently drops on
  `settings.write`; the desktop and the sidecar have to be upgraded together. —
  `protocol`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.26). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install` and run the npm packages separately,
  upgrade it with `taco upgrade` or restart it — otherwise the desktop refuses
  the connection.

## [0.4.3] — 2026-11-19

This release puts the workspace's Git state on screen, and tidies up the
plumbing behind configuration and provider requests.

### Added

- The workspace's Git state is now visible: a Git status line in the chat area
  shows the current branch (plus the detached HEAD, bare repository and "no
  commits yet" states), the file drawer marks added, modified, deleted, renamed
  and conflicted files, and you can initialize a repository or jump to the Git
  download page from the same place when Git is missing. — `sidecar` +
  `desktop`
- A single setting under Providers & Models replaces the default
  `taco/<version>` User-Agent on provider requests. — `sidecar` + `desktop`

### Changed

- The layered configuration (global, workspace, project), the skill and agent
  directories and the checkpoint stores are resolved through a single routing
  layer instead of several overlapping ones, and checkpoint writes are
  serialized so two sessions saving at the same time no longer race. —
  `sidecar`
- Only the default model, thinking level, system prompt, compaction,
  instructions and command permissions can be changed by the agent; anything
  else is refused before you are asked to approve it. — `sidecar`
- The auxiliary model selector in settings now uses the same menu component as
  the primary picker. — `desktop`

### Fixed

- Reattaching to an existing session reconciles its toolset with the current
  policy, and a tool that was temporarily unavailable is retried on the next
  attach instead of being forgotten. — `sidecar`
- Arrow keys and Enter in the file tree act on the row under the cursor
  instead of the container jumping back to the first row. — `desktop`
- Windows works again: test scripts expand their globs instead of silently
  matching nothing, the sidecar starts through the real Node binary,
  temporary files land in the OS temp directory, timed-out commands kill their
  whole process tree, and the grep tool normalizes path separators. — `all`

### Breaking changes

- The sidecar protocol is now 2.21. A 2.20 daemon silently drops the
  request-identity field when it is written, so the desktop and the sidecar
  have to be upgraded together. — `protocol`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.21). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install` and run the npm packages separately,
  upgrade it with `taco upgrade` or restart it — otherwise the desktop refuses
  the connection.

## [0.4.2] — 2026-11-16

This release is about the plugin system: every extension gets a real settings
surface, built-in plugins become configurable, and the runtime now isolates a
broken or conflicting third-party extension instead of letting it take the
workspace down.

### Added

- Plugin details and settings now open in a separate dialog. Supported
  scalar/enum settings are rendered from the plugin's own schema with
  localized, plugin-owned labels; saving writes only changed fields, and a
  restart applies them. — `sidecar` + `desktop`
- Existing built-in plugins now support validated configuration and workspace
  activation diagnostics. Git/project context refreshes after project
  initialization; OfficeCLI skill and command approval are independent
  options. — `sidecar` + `desktop`

### Changed

- Strengthened the extension runtime with atomic rollback, workspace
  activators, lazy tools, and file-access declarations. A failing tool
  candidate is skipped with its name logged, a tool name colliding with a
  built-in tool is dropped, and one extension can no longer remove another's
  file-access declaration. — `sidecar` + `desktop`
- Added workspace/session extension lifecycles with completion events and
  deterministic cleanup, validated per-extension configuration, and
  diagnostics that distinguish actual contributions from pending-restart
  state. Toggled cards stay in their current Enabled/Disabled section with a
  pending chip until restart. — `sidecar` + `desktop`
- Git context probes run in parallel with bounded timeouts, so a slow
  repository no longer eats the turn's context budget. Core display redaction
  stays enabled when the model-result redaction plugin is disabled. — `sidecar`

### Fixed

- A corrupted `taco.json` returns a structured error from the extension-config
  RPCs instead of an opaque internal one; the desktop shows a localized
  message instead of raw English, and a required secret that is explicitly
  cleared is flagged like any other required field. — `sidecar` + `desktop`
- Keys removed from a plugin's schema can be unset through the settings
  dialog, so leftover values no longer leave the configuration permanently
  invalid. — `sidecar`
- A configured enum secret now shows "configured; leave blank to keep"
  instead of looking unset. — `desktop`
- Refreshing the checkpoint list clears the previous error instead of showing
  it alongside the loading spinner. — `desktop`
- The tools panel opens without stalling: showing a tool's input schema loads
  only the one grammar it needs instead of every bundled syntax highlighter,
  so the panel no longer freezes or fails to open on a cold cache. — `desktop`
- Workspace activation probes are cached briefly while the plugins pane is
  open, so polling no longer spawns processes repeatedly. — `sidecar`

### Breaking changes

- `disabledExtensions` now also disables directory-discovered extensions.
  Previously a same-named directory extension could shadow a disabled
  built-in/npm entry; if you rely on that override, re-enable the entry or
  rename the directory extension. — `sidecar`
- `ExtensionsStatusResult` adds `workspace` / `disabledEntries` /
  `pendingRestart` and `ExtensionStatusEntry` adds `contributions` as required
  fields. The wire change is additive, but external TypeScript
  implementations of `@taco-ai/protocol` must populate the new fields. —
  `protocol`

### Upgrade notes

- Upgrade the desktop and the sidecar together (protocol 2.19). The desktop
  replaces an outdated daemon on its own; if you registered the daemon as a
  system service with `taco install`, upgrade it with `taco upgrade` or
  restart it.

## [0.4.1] — 2026-11-15

A release about cleaning up: workspaces can be removed with a preview of exactly
what gets deleted, the assistant can read saved memory in full, and the places
where concurrent work used to collide — subagent startup, scheduled jobs, and
results that have to survive a crash — hold up better.

### Added

**Workspaces can be removed, with optional cleanup.** Each workspace group gains
an actions menu offering "remove from list" or "remove and clean Taco data". A
preview lists exactly which Taco data will be deleted and which is retained, and
nothing is deleted before you confirm. Project folders, associated directories,
custom execution directories, work records, schedule definitions and inbox logs
are always retained.

**IM conversations can be hidden or deleted for good.** A hidden conversation
keeps its history and routing and comes back with an unread badge when a new
message arrives. Permanent deletion goes through the same preview, and never
touches the other conversations in the same channel.

### Changed

**Saved memory can be read in full.** Every memory entry handed to the assistant
carries a scoped read reference, so it can fetch the complete text instead of
only the summary, and can trace an entry back to the conversation it came from.
Active and archived topics share a versioned YAML codec; unmarked files keep
their existing values, and the standard timestamps and sources stay readable by
older releases.

**Background results survive a crash.** The intent to settle a finished
background agent is written to disk before the final state is recorded, and a
restart replays those settlements first. A completion notice that arrives late
says so explicitly, so the assistant corrects what it reported earlier.

**Codex communication runs through the MCP SDK.** The bridge is packaged
separately, shipped and verified by both npm and portable-runtime builds, and
freezes the permissions granted for a run.

**Management panes stay in sync.** Saving provider credentials updates the model
dropdown and the configured-provider count right away, a saved schedule shows
its new configuration immediately, schedule history and the Work pane read the
same data instead of requesting it twice, and panes refresh themselves after the
sidecar reconnects.

**Code search is more accurate and more robust.** `.gitignore` is honored
reliably (including on Windows), binary files are skipped, and every match is
counted. Without ripgrep, files over 2 MiB are skipped and the result states
that the search was incomplete.

### Fixed

**Concurrent subagent startup no longer breaks the session list.** A session
file renamed while the list is being read is retried instead of failing the
whole listing, and a freshly created child session is no longer dropped by a
concurrent cache invalidation. A subagent that fails to start is reported as an
error, with the failing stage, and extensions no longer read a failed call as a
success.

**A scheduled job no longer runs twice.** A lock is only considered expired
once the owning process is confirmed gone; a failed probe no longer deletes a
lock that is still held.

**Configuration patches no longer clear permissions or approved directories.**
Fields you do not mention keep their current value, and approved directories
can no longer be changed through a patch.

**Concurrent saves no longer overwrite each other.** IM policy and schedule
settings are written serially, so editing a schedule while the scheduler updates
its counters no longer loses data.

**A failed first question leaves no empty session behind.** Rollback counts the
messages actually on disk, so an empty session is reclaimed quietly while a
session that already has content is kept.

**Cleanup during shutdown no longer stops at the first failure.** Channels and
session resources are released one by one, so a single stuck component no longer
leaves the rest half-open.

**Memory topics that cannot be decoded are left alone.** Dates and numeric
sources keep their type, an unsupported codec version is rejected instead of
guessed, and adding or restoring a topic never overwrites an existing file that
cannot be read.

**The Codex bridge releases its resources.** The relay is closed when the SDK
transport closes, including on oversized input, and entry paths are resolved
correctly through symlinks.

### Breaking changes

- Task IDs are now unique within their list: `task-N` became `task-<listID>-N`.
  Existing task files are rewritten when they are read, but `taskUpdate` must
  use the exact ID returned by `taskList`.

### Upgrade notes

- Upgrade the desktop and the sidecar together. The desktop replaces an outdated
  daemon on its own; if you registered the daemon as a system service with
  `taco install` and run the npm packages separately, upgrade it with
  `taco upgrade` or restart it — otherwise "remove and clean" reports that it
  cannot preview the cleanup fully and refuses to delete anything.
- Clearing the workspace list no longer re-seeds a default workspace on the next
  start. Reopening the folder restores the workspace and its history.
- A hidden IM conversation returns to the list only when it receives a new
  message.

### Downgrade notes

- Back up `$TACO_HOME/memory` before upgrading, and restore the backup before
  returning to a release without the memory codec. Older readers keep the YAML
  quote characters of special names and descriptions (for example `A: B`);
  writing from the old release can permanently change those values.
- Early codec files with quoted timestamps and block YAML sources also lose
  provenance on old readers. Quoted archive ages fail `Date.parse`, so their
  retention cleanup is silently skipped. New writes avoid this timestamp/source
  incompatibility; reads do not rewrite existing files.

## [0.4.0] — 2026-11-14

A release about seeing everything at once and letting work survive: workspace
and IM conversations share one sidebar, agents and skills show where they came
from, and scheduled or inbound work waits in a queue that survives a restart.
Child agents can keep talking, and Codex joins Claude Code as a supported
runtime.

### Added

**One sidebar for every conversation.** Workspace chats and IM conversations now
appear together. You can browse and search across workspaces, keep a group open,
and see which conversations are busy, which have unread messages and which are
waiting for you — without switching workspaces one by one.

**Agents and skills show where they come from.** The Agents and Skills panes
distinguish the effective definition from the global, workspace and builtin
ones. A definition another layer hides can still be read, and you can edit
Taco's global and workspace agents without leaving the chat you are in.

**Every conversation keeps its own memory.** An IM conversation has its own
topic memory, reads the memory of the workspace it belongs to, and can opt into
the memory of other local workspaces the sidecar is running. Inherited topics
are read-only, and a memory reference fetches the full text without opening any
extra files.

**Scheduled and inbound work waits in a durable queue.** Incoming IM messages
and scheduled jobs are written down before they run. Order is kept per
conversation, a restart picks up the operation that was already accepted, and
the Work pane shows how each one ran and whether it reached its destination.

**Child agents keep talking.** `chatToAgent` gives a child more context or a
follow-up task, and `listAgentSessions` lists the children and siblings it may
address. The receipt says whether the message was accepted or finished, and the
answer still goes back to the parent that started the work.

**Claude Code and Codex children can be resumed.** Claude Code children keep
their native session and accept later messages; a message that arrives while
the child is busy is delivered on the next turn instead of interrupting the
tool it is running. Codex agents use the official SDK, install from the Agents
page, and resume their own thread.

**External agents can talk back.** Claude Code and Codex receive the permitted
`chatToAgent` and `listAgentSessions` tools for each run. Taco decides who the
sender is and which conversations it may address.

**Plan mode lets you approve a single write.** A file write outside the plan
document — but still inside the workspace or an associated directory — can be
approved on its own without leaving plan mode. The approval covers that path
for the current plan; shell writes stay blocked.

### Changed

**Reconnecting keeps the conversation intact.** A reconnect restores the partial
reply, the running tools, queued input, pending approvals and child
conversations. Progress stays on the original agent card, and the panel
reconciles live updates with the full history.

**More fits on screen at a glance.** Agent and plugin panes use a wider layout,
catalogs share the same controls and headings, markdown tables are rounded, and
message details — timestamps among them — appear on hover instead of crowding
the message.

**The assistant is told what it can actually do.** Prompts explain how to find a
child, what a receipt means, which siblings are reachable, and that later
context has to be sent explicitly. Saved memory and project context can no
longer grant a new approval through an embedded control tag.

**Files and queues are written once.** Task lists and results are published
atomically, so a crash cannot leave half a file behind, and the scheduler only
reads the entries that are still open.

### Fixed

**Switching conversations no longer gets stuck.** An outdated new-chat request
no longer cancels the conversation you picked afterwards. Restored groups load
their conversations, and panels that belong to the chat close when you leave
it.

**Editing an agent keeps its definition.** Custom file names and hidden global
definitions stay readable and editable, and unchanged working directories and
Codex tool restrictions survive a save.

**Stopping and replaying work respects the right run.** A cancellation that was
deferred still takes effect after a restart, a replayed batch keeps its own
waiting question, and a session that triggers its own scheduled job returns
right away instead of waiting for itself.

**Receipts say what really happened.** Follow-up messages that a turn limit
dropped are no longer reported as finished, messages handled together do not
start a second continuation, and shutting down settles the open receipts before
clearing the execution state.

**A failed answer keeps plan mode on.** Work that was cancelled or expired, a
busy conversation, or a receipt that could not be saved will not approve the
plan by accident, and a retry stays tied to the plan you reviewed.

**Opening a local file or folder works again.** The action that opens the
workspace folder or a session log in the browser now opens the path instead of
doing nothing.

### Breaking changes

- The protocol moved from 2.13 to 2.18. The new desktop needs matching support
  for scoped catalogs, layered memory and `memory.read`; older clients keep
  receiving capability-based projections for inbound Work and the memory layers.
  Keep the desktop and the sidecar on the same release line.
- `agentContinue` is gone. Use `chatToAgent` both for a message to a running
  child and for a follow-up after it finished. Existing history stays readable,
  but old calls appear as plain tool records and take no part in the agent
  topology or in recovering a run. An interrupted legacy call is not resumed
  automatically.

### Upgrade notes

- Upgrade the desktop and the sidecar together; a running daemon may need a
  restart to pick up the new protocol and runtime code.
- Codex agents use the provider, model and credentials from your own Codex
  configuration under `$CODEX_HOME` (default `~/.codex`). Leave the model empty
  to inherit it, and a custom provider with its own credentials needs no OpenAI
  login. Claude Code still needs its own CLI and Agent SDK; the in-app
  installation card applies to Codex only.
- Native Claude Code and Codex sessions are stored apart from the conversation
  history Taco shows. Native storage supports resuming, but it does not mean
  the session appears in the original application's conversation list. Older
  Claude Code history without a native session cannot be resumed.
- IM topic memory is now per conversation. Topics stored under the earlier
  shared identity are not copied over automatically — review them before moving
  any notes. The hand-written `MEMORY.md` stays shared, and associated and
  system topics are inherited read-only.
- Delivery to an IM platform is still at-least-once. A child message that was
  interrupted and cannot be confirmed is not resent, and old inbox batches
  that were still dispatching without a Work handoff are not replayed, because
  their earlier outcome is unknown.

## [0.3.9] — 2026-11-09

A release about background work that can wait for you: a scheduled job or a
background agent that needs an answer now says so, can be stopped, and no
longer gets lost when the connection drops. The chat also grew a memory of
its own — every conversation keeps its own draft, its own state and its own
attachments.

### Added

**Background work can wait for you.** A scheduled job or a background agent
that pauses for an answer or a command approval shows as "waiting" in the Work
pane, together with what it is waiting on. Running and waiting tasks can be
stopped there, and finished records can be deleted.

**Sending an answer twice is safe.** A lost response or a restart no longer
loses your answer; resubmitting the same answer continues the same run
instead of repeating it.

**Each chat keeps its own draft.** Text, attachments and the chosen model are
remembered per chat, and a message that may not have been delivered can be
pulled back into the input box.

**Notifications stay with the account that started the work.** A finished
background task is still delivered after a token refresh, but switching
accounts no longer sends the old notification to the new one.

**Stopped agents keep what they found.** A subagent that is cancelled or times
out returns the partial results it had already produced.

### Changed

**The composer tells you where the conversation stands.** Sync pending, run
state unconfirmed and partially shown history are surfaced under the input
box, and "open chat" reaches the conversation that is actually waiting on you.

**Waiting questions expire on their own.** A question left unanswered for
seven days is closed and kept as a record; late answers are refused instead of
reviving a dead run.

**IM channels got friendlier.** The assistant asks its question in the reply
instead of raising an error it cannot show, re-binding a WeChat account can be
cancelled instead of hanging on the QR login, and an explicit request for a
reply language now wins over the configured one.

**The assistant converges instead of over-checking.** Project instructions,
skills and memories can no longer override the core rules, and a scoped task
is no longer widened into an open-ended investigation.

### Fixed

**Switching chats no longer mixes them up.** Late responses from a previous
chat are discarded, state is kept per chat, history that fails to load is
reported instead of rendered as an empty conversation, and merging history
with live updates no longer loses or duplicates messages.

**Answers and attachments survive a failure.** An answer that fails to submit
keeps its question card so you can send it again, and pasted image previews
and the model choice no longer break when you switch chats.

**Stopping no longer kills the next run.** A stop request is matched to the run
it was meant for, text dropped by a stop returns to the chat that asked for
it, and approvals from before a restart are not offered again.

**Work bookkeeping is more accurate.** A late result from an earlier attempt
can no longer overwrite a run that is still waiting, work records recover
after a crash instead of being marked failed, and deleting a chat marks the
work attached to it as interrupted rather than leaving it "running" forever.

**Unbound channels and IM routing behave.** Cleared credentials are honoured
even if a default remains in the config file, and work started on an IM
channel finds the right conversation.

### Breaking changes

- The protocol moved to 2.13 and Work gained a "waiting" status. Clients that
  do not announce `workWaiting` keep receiving `running`, so older desktops
  keep working. `work.cancel` and `work.delete` are new RPC methods; a
  sidecar that predates them answers `unsupported`. Keep the desktop and the
  sidecar on the same release line.
- The work store does not downgrade: a daemon older than 2.11 cannot read the
  new work records, so rolling back needs a matching backup.
- One question, one answer. Resubmitting a *different* answer for a question
  that was already answered is refused with `invalid_state`, and a question
  left for seven days or cancelled with its work no longer accepts an answer.

### Upgrade notes

- The desktop and the sidecar should be upgraded together. The Work pane's
  stop and delete actions, and the "waiting" status, need a sidecar from this
  release.
- Deliveries are still at-least-once. Deleting a work record does not recall a
  message the platform already accepted, and a new account will not receive
  an old notification.

## [0.3.8] — 2026-11-07

A patch about giving the agent a bit more room to work: file edits can be
rolled back, a separate model can take over the small background jobs, and the
memory behind them is a little more structured.

### Added

**Edits can be rolled back.** Checkpoints are grouped by the chat that created
them, and a reply that changed files offers a one-click undo; files changed
again afterwards are skipped rather than overwritten.

**An auxiliary model for the small jobs.** Session titles and memory extraction
can run on a separate, cheaper model with its own reasoning level. When it is
unset or fails, the session's own model takes over.

**Memories carry a bit more context.** A memory body can hold one durable theme
instead of a single sentence, an entry can show which conversations it came
from, and the assistant can page back through an earlier conversation to check.

**Memory upkeep settings live in the Memory pane.** The consolidation
thresholds moved next to the memory list, and archived memories can be purged
after a retention window.

### Changed

**Automatic memory extraction is more selective.** It writes only what it can
point at, skips a conversation it already saw, and backs off instead of
retrying on a timer.

**The list panes read as cards.** Agents, Tools, Skills and Memory show a card
per entry with its description and tags, and the Tools filters are one-click
chips.

**The app is easier to drive from the keyboard.** The chat list moves with the
arrow keys, inputs keep a visible focus ring, approval choices are four
clearly separated buttons with "Always allow" highlighted, and the whole chat
row is clickable.

**Permanent deletions are guarded.** Every destructive confirmation uses a
danger-styled button and opens with focus on Cancel, so a reflexive Enter no
longer destroys anything.

**Secondary text is easier to read.** It now meets WCAG AA contrast in both
themes, and the smallest labels are no longer microscopic.

### Fixed

**In-app updates work on macOS again.** The update archive is now packaged in
the format the updater expects, and the release pipeline verifies it before
publishing.

**Subagent replies no longer leak into your IM channel.** A background agent's
output returns to its parent chat, which decides what (if anything) to send
you.

**Stopping a task now really stops the background agent.** Cancelling while
the agent is still starting no longer lets a model run start anyway.

**A shell command that ignores the stop signal no longer hangs.** Its whole
process group is terminated, so leftover background children cannot keep the
command running.

**Archived memories are cleaned up on schedule.** Memories archived by earlier
versions now expire based on when they were first created.

### Breaking changes

- Memory consolidation and memory entries changed shape: the scheduled job's
  `minChanges` and `model` arguments are ignored, consolidation now runs on
  the default model, a memory is a topic rather than a sentence, and the
  length limit moved from 1000 to 2000 characters. Existing files stay
  readable.
- Restoring a checkpoint now requires that chat to be open; the other groups
  offer "Open chat" instead.
- The protocol surface grew a little: `checkpoints.restore` now returns a
  `conflicts` array, `memory.list` entries carry the optional `sources`,
  `explicitlyRequested` and `archivedAt` fields, and a `memory.changed` push
  event was added. Keep the desktop and the sidecar on the same release line.

### Upgrade notes

- Memory consolidation now runs on your default model. If you had a dedicated
  consolidation model configured, point it at the auxiliary model setting
  instead.
- macOS in-app updates install properly now. The 0.3.7 updater archive was
  broken, so if 0.3.7 never offered you an update, update once by hand.
- `taco.json` gains two optional keys, `liteModel` and `liteThinkingLevel`,
  for the auxiliary model. Existing config files need no change.

## [0.3.7] — 2026-11-04

A patch on top of v0.3.6: a channel that cannot start because its dependency is
missing can now be repaired from the app, the desktop no longer races itself
into starting several daemons, and the agent runtime moves to the Pi 1.5 model
stack.

### Added

**A missing channel dependency can be installed from the app.** When a WeChat
or WeCom channel fails to start because its optional SDK is not installed, the
failed card in the Channels pane now offers "Install dependency and retry". One
click installs the dependency and retries the channel; a dependency that is
already installed can be retried without installing anything.

### Changed

**The agent runtime moves to the Pi 1.5 model stack.** New models and upstream
provider and auth fixes now arrive by bumping the dependency, and model calls
can be recorded as spans and metrics through the harness telemetry API.

### Fixed

**Concurrent workspace opens no longer start several daemons.** The desktop app
keeps a single owner across the whole startup sequence, so parallel opens can no
longer race into competing daemons.

**A daemon that loses the startup race no longer removes the winner's socket.**
The sidecar now confirms who owns the control socket before reusing it, and
never unlinks a live one.

### Upgrade notes

- The Channels pane can install the optional channel dependency for you. You no
  longer need to open a terminal to install the WeChat or WeCom SDK by hand —
  the app does it, and retries the channel straight away.
- The published sidecar now pulls the Pi harness from npm instead of a local
  tarball. Nothing to do on your side; the dependency arrives with the install.
- Everything else in 0.3.7 is the same as 0.3.6.

## [0.3.6] — 2026-11-04

A patch on top of v0.3.5: the sidecar no longer refuses to start on a machine
that does not have the optional channel SDKs installed.

### Fixed

- The sidecar starts without the optional channel SDKs. The WeChat and WeCom
  SDKs are now loaded on demand, so a machine that never installed them runs
  the sidecar as usual, and only hears about the missing SDK when it actually
  creates that channel.

### Upgrade notes

- If you installed 0.3.5, please move to 0.3.6. The sidecar in 0.3.5 loaded
  the optional channel SDKs while starting up, so it could refuse to start at
  all on a machine without them. The desktop app shipped the same sidecar, so
  the desktop build needs the update too.
- Everything else in 0.3.6 is the same as 0.3.5.

## [0.3.5] — 2026-11-04

A release about keeping score of the work that happens while you are not
looking: background runs and scheduled fires are now recorded, visible, and
delivered.

### Added

**A "Background work" pane.** Background subagents and scheduled fires are
recorded, and the new pane shows what is running, what needs attention, and
what has finished. A row can open the conversation that started the work, and
a notice that was never delivered can be sent again.

**A run history for every schedule.** Each schedule opens a History dialog
with its recent runs — when they ran, how long they took, how they ended, and
the answer they produced.

**Background answers reach your chat reliably.** The result is kept with the
record and delivered to your channel with retries, and a daemon restart in the
middle of a delivery picks up where it left off.

**A read-only `ls` with a path pattern no longer asks for approval.** In a
local automatic session with no deny rules, `ls src/*` simply runs.

**MCP servers load on demand.** A workspace no longer waits for every MCP
server to connect at startup, and adding or removing one no longer asks for a
restart.

**Background runs get a time limit and a heads-up.** An agent profile can set
a timeout in minutes, the agent is told when it is close to that limit, and a
timeout reads differently from a stop you asked for.

**A read-only subagent cannot write files.** The tools an agent profile
declares are now a hard boundary, and a read-only agent is told up front that
it cannot write.

### Changed

- The right panel takes a share of the chat area — 30% by default, never more
  than half — instead of a fixed width, so it behaves the same on a wide
  display and a narrow one.
- A scheduled fire is recorded, and settles honestly: a prompt that joined a
  turn already running is reported as merged, and a run you stopped is
  reported as stopped rather than failed.
- The schedules list is one line per schedule, with icon actions, a "last run"
  column, and a warning when a schedule retired itself after too many runs or
  too many failures.
- MCP servers are shared where it is safe: HTTP servers are shared between
  workspaces, while each IM workspace keeps its own MCP connection private.
- The desktop follows the system's "reduce motion" setting, and panel opens,
  height collapses and icon swaps are now animated.

### Fixed

- A failed background subagent shows as failed and keeps its session, so the
  history stays reachable.
- A schedule's run history survives a restart, and a run that hangs can no
  longer lock the schedule forever.
- The panel width transition no longer lags: dragging, resizing and the
  keyboard all move it at the same speed.
- The screen reader announces the panel's real range, and the schedule actions
  stay in view.

### Breaking changes

- The wire protocol advances 2.7 → 2.10. The desktop refuses an older daemon,
  so keep the desktop and the sidecar on the same release line. The new
  surface is `work.list`, `work.get` and `work.retryDelivery`, plus a
  `work.changed` push.
- `mcp.createConfig`, `updateConfig` and `deleteConfig` return
  `requiresRestart: false`; it used to be `true`.
- `agents.write` accepts `timeoutMinutes` (1–600) and `maxTurns` up to 500
  (was 200). `agents.list` and `agents.read` return `timeoutMinutes`.
- Read `WorkSummary.sessionId`; `parentSessionId` remains as a deprecated
  alias.
- `jobs.history` reports a fire that is still going, not only finished ones.
- `@taco-ai/protocol` exports `THINKING_LEVELS`, `CUSTOM_PROVIDER_APIS` and
  `MCP_TRANSPORT_KINDS` as public constants; the values they hold are
  unchanged.

## [0.3.4] — 2026-10-31

A release about finding things again: the sidebar can now search every session
in a workspace, and the file-tool policy is decided in one place.

### Added

**Search your sessions.** The sidebar searches the whole workspace, not just the
page you have loaded. It also gained its own new-chat button.

### Changed

- Pending command approvals open next to the notification bell instead of
  covering the chat, and resolving one keeps the panel open while the rest are
  queued.

### Fixed

- A toolset change reaches every open session: an MCP server or a skill added
  mid-conversation now shows up in all of them.
- Tools no longer disappear mid-turn: a tool the model loaded on demand stays
  available.
- Chat sessions respect the file-tool policy: a session that denies file tools
  no longer loads them, and the model is told which tools are unavailable.

### Breaking changes

- The wire protocol advances 2.6 → 2.7. `session.list` takes an optional
  `query`. Keep the desktop and the sidecar on the same release line; a newer
  desktop refuses an older daemon at startup.
- `@taco-ai/shared` breaks: every typed client method takes a single params
  object now. `client.sessionPrompt(workspace, sessionId, text)` becomes
  `client.sessionPrompt({ workspace, sessionId, text })`.

## [0.3.3] — 2026-10-30

A release about the agent learning to see: you can hand it any file, it can read
a PDF, look at a picture, and answer a question about the photo you sent it
from a chat app.

### Added

**Attach any file.** The desktop attaches any file type now, up to 8 per
message and 25 MB each.

**PDFs the agent can read.** `read` extracts the text layer of a PDF, and
renders the first 5 pages of a scan as images. Four on-demand tools —
`pdfMerge`, `pdfSplit`, `pdfFill` and `pdfFields` — merge, split, fill and
inspect PDF forms.

**Images the model can see.** Pictures returned by MCP tools are forwarded to
the model, and a model you added yourself can declare image input.

**Photos sent from chat apps.** Pictures and files from WeChat and WeCom reach
the model now. A photo and its caption arrive as one message, not two.

### Changed

- A command approval requested from a chat app is refused right away instead
  of hanging, and the model tells you what it wanted to do.
- RPC parameters are validated, and a rejected request reports which field was
  wrong.
- The desktop asks for confirmation before deleting an MCP server, a permission
  rule or a scheduled task. Screen readers hear errors that were previously
  silent.

### Fixed

- Changing the memory switch, the system prompt or the MCP server list no
  longer interrupts the sessions that are running.
- A stale config lock no longer makes every settings save time out.
- The daemon error log is capped and rotates, and the push log no longer
  stalls the app.
- Restarting the sidecar from inside the desktop app lets it connect again on
  its own, and attachment thumbnails render.
- A tool installed after a session was created is available in that session.
  The shell tool no longer reaches for here-documents, which always needed
  approval.

### Breaking changes

- The wire protocol advances 2.4 → 2.6. Keep the desktop and the sidecar on
  the same release line; a newer desktop refuses an older daemon at startup.

## [0.3.2] — 2026-10-26

A release about memory that stops growing: a nightly job consolidates what the
agent learned, the model can search the questions you asked before, and a
session that used to take a minute to open now opens in a second.

### Added

**Memory consolidation.** A built-in nightly job proposes merges, rewrites and
archives per workspace in one model call. The first plan for a workspace is
always a preview — nothing is written until you apply it — and every run can be
undone. The memory pane became its review surface: the plan, the run history
and the archived entries, with archived topics restorable from there.

**Cross-session search tools.** `sessionSearch` and `sessionList` are deferred
tools that let the model answer "have I asked about this before?" from the
questions you typed in past sessions of the same workspace.

**A guide through your own messages.** The chat pane grew a rail of markers,
one per message you sent: hover for a preview, click to jump, and the arrow
keys, Home and End move between them.

### Changed

- The wire protocol advances 2.3 → 2.4 for the `memory.dream*` and
  `memory.restoreTopic` RPCs, the `dream` / `dreamScheduled` fields on
  `memory.list`, and `Job.builtin` on `jobs.*`. A 2.4 client refuses a 2.3
  daemon at handshake, so keep the desktop and the sidecar on the same
  release line.
- Opening a long session no longer stalls the main thread: only the last ~40
  messages render, the highlighters are preloaded, and a skeleton holds the
  place while the history loads.
- A user-added model inherits the provider's reasoning flag, output cap,
  compat and thinking-level map. `CustomModelEntry.reasoning` overrides it.
- The desktop renders Mermaid diagrams with `pele` instead of `mermaid`,
  which drops mermaid and its 109 transitive packages and shrinks the lazily
  loaded chart chunk from ~1.6 MB to ~250 kB gzip.

### Fixed

- Memory is extracted once per run. Extraction used to fire on every
  `turn_end`, so a 30-tool-call run extracted 30 times over the same
  transcript and injected ~18 KB of duplicated topics per call.
- Sidecar pushes arrive once. Concurrent `start()` calls each subscribed,
  so every push and every RPC response was parsed and dispatched twice.

## [0.3.1] — 2026-10-23

A release about how far the agent may reach: a workspace can be granted
extra directories, the agent can change your config once you approve, and
a third-party conversation can no longer read your disk.

### Added

**Associated directories.** A workspace — or an IM channel — can be granted
extra absolute paths, and the shell, the write tools and the agent editor
may act inside them. MCP servers, extension tools and subagent tools stay
anchored to the workspace's own root.

**Config changes behind your approval.** Two deferred tools read and patch
the global config, and every patch goes through the approval prompt before
it is written. API keys are never handed to the model.

**Project-scoped agents.** The agent editor can write
`<workspace>/.taco/agents`, where a definition shadows a global one of the
same name, and a `claude-code` agent can pin its own run directory.

### Changed

- The wire protocol advances 2.2 → 2.3 for the `workspace.associations.*`
  and `config.patch` RPCs. A 2.3 client refuses a 2.2 daemon at handshake,
  so keep the desktop and the sidecar on the same release line.
- The system prompt carries an `<environment>` block, and every injected
  tag names its origin, so a system event cannot pass for your approval.
- A model's context window can be declared in the provider panel; it used
  to be overwritten with the server default on every save.

### Fixed

- An IM conversation can no longer read files outside its own directory —
  `read`, `grep` and `glob` used to be exempt from the path fence.
- Stopping the first turn no longer deletes the new conversation.
- Opening a subagent's history no longer fails with "Session is already
  open": handle access is now serialized per session id.
- A session whose model was dropped from the catalog switches to a live
  model, preferring one on the same provider.

## [0.3.0] — 2026-10-20

A release about knowing what the agent is about to do: shell approvals are
decided from the parsed command instead of its text, the approvals waiting on
you are visible from anywhere in the app, and provider settings — key,
endpoint, model list — live in one place with a test that exercises the path
a session really uses.

### Added

**Approvals that read the command, not the string.** The sidecar parses bash
and PowerShell before it decides whether a command may run, so a quoted
metacharacter, a `sudo` prefix, a `find -exec`, a combined container option
or a benign `git -c` no longer slips past a rule meant to catch it.
`commandPermissions` grows separate `allow` and `deny` lists and an
`allowedDirectories` field, and the shell grammars ship inside the sidecar
and desktop bundles.

**Approvals you can find.** An always-visible button lists the approvals
every workspace is holding, a modal shows the command and the reason behind
each one, and the sidecar denies the whole batch as soon as no client can
answer instead of waiting on a request that would never arrive. IM approval
requests surface the same way.

**One control per IM policy field.** The parent layer's value is tagged with
that layer's name, so a single dropdown can say what it inherited and what
you are overriding. The two working-directory fields collapse into one
`shared` / `per-chat` / `custom` picker.

**Provider settings in one panel, with a connection test.** Built-in and
custom providers share one card and one editor. The test sends one minimal
chat turn through the same path a session uses, so a pass means the key, the
endpoint, the protocol and the model id all work together — many relays
answer `/models` while refusing chat, or the other way round. Failures are
classified so the panel can name the fix, and a saved key can be revealed in
place while staying masked by default.

### Changed

- The harness runtime now lives in `@taco-ai/pi-harness`. Pi 1.0 removed
  `AgentHarness` from `pi-agent-core` and left no stable replacement, so the
  surface moved into a package this project publishes itself; `pi-ai` moves
  from 0.99.2 to 1.3.0. The on-disk session format is unchanged.
- The wire protocol advances 2.1 → 2.2. `provider.listModels` takes
  `{ providerId }`, `settings.write` carries `providerExtraModels` /
  `providerHiddenModels`, and `providers.revealKey` is new. A 2.2 client
  refuses a 2.1 daemon at handshake — a 2.1 daemon answers `settings.write`
  with `ok` while dropping those fields, so model-list edits were being lost
  silently. Keep the desktop and the sidecar on the same release line.
- `auto` mode approves more than it used to. It used to auto-pass strictly
  read-only commands only, and anything that could change the workspace asked
  first; the decision now comes from the parsed command, and what always asks
  is a built-in floor — privilege escape, destructive commands, external side
  effects. Everything else passes without a prompt in `auto` mode.
- An IM policy file written by 0.2.10 or earlier migrates to `ask` the first time
  it is loaded, because `auto` in an IM policy now allows every command outside
  the deny lists and reading an old file verbatim would have widened it
  silently. The working directory is one field now: `binding` and
  `perChatScratch` are replaced by `executionDir`, and the old fields are
  still read from existing files.
- Tool results are capped by size before they enter the session, and grep
  caps by bytes rather than by line count, so one verbose command can no
  longer push a whole conversation past the model's context window.

### Fixed

- A default model that stops resolving no longer bricks the workspace. When
  the catalog moved under it, construction returned nothing — every
  `session.create` failed with "no model configured" pointing at the wrong
  thing — while the hot-reload path kept the previous value and looked fine
  until the next restart. Both now fall back to the first catalog model, and
  deleting the default provider clears the default instead of leaving it
  dangling.
- An IM channel that lost its network connection reconnects on its own
  instead of waiting for the app.
- A failed subagent now reports how far it got and whether it can be resumed.
- The edit card renders from the harness's unified patch, so the line numbers
  on it are real.

## [0.2.10] — 2026-10-16

A one-line fix: the input box goes back to the bottom of the window, where
it belongs.

### Fixed

- The input box stays at the bottom of the window. Since 0.2.9 it scrolled
  along with the messages, which held it down only while the conversation
  was long enough to fill the pane; in a short conversation it floated
  right under the last message, halfway up the window.

## [0.2.9] — 2026-10-16

A subagent can now work inside your own Claude Code CLI, the agents that
give a subagent its job can be written from the desktop, and a session
that's still working no longer looks like it's done.

### Added

**A second runtime for subagents.** An agent marked `claude-code` hands
its work to the `claude` you already have installed and signed in to,
instead of running inside taco. You pick which tools it has and how it
asks permission, and you watch it work live in the panel.

**Agents you can edit from the desktop.** The agents panel can now create,
edit and delete agent definitions — no more hand-writing files — and a
saved change takes effect right away in every open workspace, without a
restart. An agent that is only a set of tools, with no personality of its
own, can now say so instead of being left with a blank prompt.

**Panels that open themselves.** When a turn spawns a subagent or starts a
task list, the task and subagent panels come up on their own, once per
run, so you don't have to go looking for them. Reopening a session that
was already running stays quiet.

### Changed

**One visual language.** The interface reads as a single design rather
than a stack of separately-built panels.

### Fixed

- A session that is still working no longer looks like it finished.
  Switching away mid-run and coming back, or starting a new chat while
  another session was busy, both marked the running session as stopped
  even though it carried on.
- The CLI stops instead of taking over another install's daemon. Launching
  taco while a live daemon from a different checkout or bundle was running
  used to quietly kill it, leaving you connected to an old build with
  nothing to explain it; it now says what's in the way and how to fix it.

## [0.2.8] — 2026-10-14

A reliability release: the agent stops being told about tools that don't
exist, stops deadlocking on its own compaction, and no longer walks
around the permission gate with a `~` in the path. Deleting a session now
takes its subagents with it.

### Added

**Global skills and agents from `write`.** From a local main session,
`write` now reaches `$TACO_HOME/skills/` and `$TACO_HOME/agents/`
directly, without a permission prompt — installing a skill no longer
requires an approved shell command.

### Changed

- Prompts no longer advertise capabilities the harness doesn't have: an
  `edit` parameter that isn't one, read-before-edit enforcement that
  doesn't exist, tools missing from the catalog, and tool calls described
  as sequential when they run concurrently.
- Subagents no longer receive `agent`, `askUser`, `planEnter` or
  `planExit`, so a child can't ask the user a question it has no way to
  deliver.
- The desktop shell is tidied into one system — panes now share surface
  tiers, heading alignment, and button and modal primitives.
- Pi moves `0.86.1` → `0.99.2`, the last release before Pi 1.0 relocates
  the agent harness out of `pi-agent-core`. The bundled OpenRouter catalog
  dropped 16 model ids, so a `defaultModel` pointing at one now starts
  with no default model.
- `session.delete` now emits one `session.deleted` frame per session id
  removed, not just the target.

### Fixed

- The permission gate no longer leaks `~`, `@` and `file://` paths:
  `write ~/.zshrc` passed the workspace-containment check because the path
  was compared before pi expanded it.
- Auto-compaction no longer deadlocks. Compaction scheduled from the
  idle-owner callback waited on the very lock it already held, so a session
  past its threshold hung instead of compacting.
- Stopping a shell command now stops what it started. Surviving
  grandchildren could hold stdout open and freeze the tool call forever;
  POSIX now signals the whole process group.
- Deleting a session takes its subagents with it: `session.delete`
  cascades across the session tree instead of orphaning each one's task
  store and results.

## [0.2.7] — 2026-09-23

Subagents become background citizens: they no longer block the turn, can be
stopped one at a time, and no longer lose their result to a restart.

### Added

**Background subagents.** A subagent keeps running after its tool call
returns and delivers its result when it finishes. The desktop panel gains a
Stop button that cancels a single background subagent, and a result now
survives a sidecar restart or a parent session that was never reopened in
time to catch the live notification.

### Changed

**Cheaper repeated turns.** Live context is now folded into the prompt in a
way that no longer invalidates the provider's prompt cache every turn.
Subagent cards also report the correct status in more cases — an interrupted
subagent shows as an error rather than quietly completing, and a finished one
no longer sticks on "running".

### Fixed

- Shell commands that catch or ignore `SIGTERM` no longer hang forever,
  including when the user cancels them.
- The `memory` skill stays available for the whole conversation instead of
  being dropped after its first use.
- A subagent that already succeeded is no longer overwritten with a spurious
  failure by a delivery hiccup.
- Session and subagent previews now open when using a custom `TACO_HOME`;
  they used to fail silently with no error message.

## [0.2.6] — 2026-09-20

Session titles become summaries rather than truncated first messages, and
two prompt-cache fixes cut the cost of long-lived sessions.

### Added

**LLM-derived session titles.** Titles carry their provenance — placeholder →
LLM summary → explicit rename — with the summary re-derived after each
completed run and pushed live through a new `session.renamed` event. A manual
rename is terminal and is no longer overwritten by a later summary. The title
bar also gains quick language and theme menus.

### Changed

Rust CI (clippy and `cargo test`) for the Tauri shell now runs on every PR
instead of only at release-tag time.

### Fixed

- Manual Compact is sized from current usage rather than the auto-compact
  budget, so a session far below the auto threshold no longer retains
  everything and produces an empty summary.
- Skill hot reload no longer rebuilds a byte-identical system prompt, so a
  no-op rescan no longer forces a KV-cache miss on every session attached
  afterward.

## [0.2.5] — 2026-09-19

Subagent runs stream live progress and become resumable, and compaction is
driven end-to-end from the sidecar lifecycle.

### Added

**Streamed subagent progress and a resumable child session.** A durable
recovery handle is published as soon as a subagent's child session exists, and
live turn updates fold into the running tool card — an interrupted
`agent` / `skill` call can resume via `agentContinue`, and the desktop can open
the child session mid-run. The context-usage ring also gains a Compact button
that triggers `session.compact` below the auto threshold.

### Changed

Compaction is owned directly by the sidecar lifecycle (pi 0.85 dropped the old
before/after hooks), derives its settings from the user's threshold for every
path, and collapses to a single LLM call. Subagent progress is read from
`turn_end` instead of re-reading the child's branch. Read-only git inspection
commands (`git blame`, `git rev-parse`, `git ls-files`, `git merge-base`,
`git describe`, and the read-only forms of dual-use verbs) are auto-allowed
for `explorer` / `reviewer`; mutating siblings still ask.

### Fixed

- Pinned skills survive compaction: `<skill_body:NAME>` was not balanced XML,
  so pin, TUI hide, and the reinjector could not see it — it is now emitted as
  an XML attribute with per-name dedupe.
- Subagent sessions no longer show up as top-level sessions in the chat list,
  which is now sorted by last user-visible message instead of file mtime, so
  upgrading no longer stamps every old session as "just now".
- Subagent panel messages no longer inherit the main-chat gutters.

## [0.2.4] — 2026-09-17

File preview becomes format-aware, and the Windows installer stops stomping a
running daemon.

### Added

**HTML in file preview.** The preview popup renders HTML inline and adds an
explicit "open in system viewer" affordance, so the path-to-browser round-trip
no longer requires leaving the app or hand-copying paths. The debug dock also
becomes draggable, and the subagent panel gains a message-meta row.

### Changed

Tool card layout is overridable per tool, so one tool's awkward region can be
reshaped without polluting the default for the others; the default summary
drops its JSON tail so cards read as prose first. Skill load, hot-reload, and
extension diagnostics now route through a single logging helper.

### Fixed

The Windows installer asks the running daemon to shut down before swapping the
`.exe`, so a long-running install no longer leaves a stale or partially
updated sidecar.

### Security

The updater bundle embeds the base64 of the whole `.pub` file rather than raw
bytes inline, so a tampered or truncated key fails the same way on every
platform instead of silently differing per architecture.

## [0.2.3] — 2026-09-16

Subagents get a first-class side panel, and the sidecar's derived state stops
being captured at construction time.

### Added

**Subagent side panel.** The right rail gains a subagent panel alongside the
Tasks / Files drawer, with the agent card as its entry point and a
drag-resizable width. The panel list derives straight from the message stream,
so it stays in sync without per-source invalidation plumbing. On the sidecar
side, unknown tools now reject absolute paths at the fence, and a request to
cancel compaction is no longer silently dropped.

### Changed

Long-lived consumers receive a `resolveX: () => X` thunk instead of a snapshot
of mutable config, with a name-comparison guard that keeps steady-state prompts
byte-identical. The sidecar's internal runtime is split by concern and every
"wait for an async capability" path goes through one `withDeadline`.
`WorkspaceId` / `SessionId` / `ToolCallId` are branded so passing the wrong ID
across a module boundary is a compile-time error. Right-rail exclusivity
collapses to a single state source.

### Fixed

- `SubagentPanel` is mounted inside `SubagentProvider`, so its context is
  stable; the drag handle keeps the rail width inside a moving bound.
- Push sequence numbers stay continuous across a sidecar restart, so
  reconnecting clients no longer see spurious gaps.
- Onboarding is gated on a settled flag rather than a transiently non-empty
  `cwd`.

## [0.2.2] — 2026-09-14

Mid-turn steering arrives on the wire, and scheduled jobs gain honest run
reporting.

### Added

**Steer and follow-up.** `session.steer` injects a message into a running
turn, `session.followUp` queues one to run after it ends, and
`session.cancelQueued` removes a queued follow-up. The wire protocol advances
to 2.1 and `session.steer` now returns `{ mode, entryId }` so a 2.0 daemon
cannot be misread as a successful enqueue. Scheduled jobs also gain run caps:
`max_runs` bounds accepted fires and `max_consecutive_failures` is a circuit
breaker that records its reason and detaches the timer.

### Changed

The workspace rebuilds its toolset at the start of every turn and merges the
result into the active session, so policy / IM / extension changes reach a
live conversation on its next message without invalidation plumbing.

### Fixed

- `runNow` / `runJob` return `JobRunResult { status, error }`; "ok" now means
  the fire was *accepted*, not that the turn completed.
- A job force-fired from inside its own IM conversation degrades to a queued
  follow-up instead of self-deadlocking on a busy lane.
- The session active-tool allowlist re-aligns on attach, with retryable
  candidates exempted.
- The `officecli` skill directory ships inside the desktop bundle.

## [0.2.1] — 2026-09-11

Two new built-in skills, manual sidecar restart, and a wider read-only
allowlist.

### Added

- **`officecli`** ships as a built-in extension that bundles the skill and
  allowlists its shell commands in memory, so Office-document workflows don't
  prompt on every call; disabling the extension drops both.
- **`taco-configure`** — an umbrella skill for remote skill install, agent
  authoring, and atomic patches to `$TACO_HOME/taco.json`.
- Manual sidecar restart from **Settings → App**, replacing
  `taco stop && taco start` when the daemon's reconnect ladder gives up.
- Decisions route through `askUser` instead of prose questions, and a denied
  command is no longer re-routed to the same outcome via another command.

### Changed

The read-only allowlist grows to cover the everyday shell toolbox — file
inspection, text search, hashing, and `find` with safe predicates. `find`
flags that write files or spawn commands still trip the ask gate.

### Fixed

- The Files drawer toggle stays visible on the new-chat splash, and images
  inside the drawer preview inline.
- `channels.list` and `channels.create` share the same view of configured
  instances.
- `{subagent_delegation}` markers no longer leak into the rendered system
  prompt.

## [0.2.0] — 2026-09-10

The sidecar moves to Pi 0.85.1 end-to-end and into the long-lived daemon
model, and the desktop becomes tray-resident.

### Added

- **Pi 0.85.1 migration.** Streaming output works again (the sidecar mirrors
  the new per-message payload back to the legacy field), a `toolResult` with
  `terminate: true` is a valid closing reply rather than a role mismatch, and
  a sidecar restart resumes an interrupted run while logging how it ended.
- **Daemon supervisor.** The `cli` package is promoted to a first-class entry
  point (`start` / `status` / `stop` / `install` / `uninstall` / `upgrade`);
  release builds attempt `taco install` on first launch to register a
  LaunchAgent (macOS) or Task Scheduler task (Windows).
- **Tray-resident desktop.** A system-tray entry, single-instance window, and
  the "Close hides to tray, Quit exits for real" lifecycle.
- A new-chat welcome experience on cold start, workspace switch, and sidecar
  restart, plus a "Chats" rename with unified row height, a task-panel toggle
  with an unfinished-task awareness dot, and the context indicator moved into
  the input row.

### Changed

Wire tool events are named `tool_start` / `tool_update` / `tool_end`, and
`LaneBusy` becomes a tagged error rather than a thrown `AgentHarnessError`.
`CreateSessionResult.assistantMessage` widens to `AgentMessage`. README gains a
first-launch section for the unsigned macOS / Windows binaries, and the
`pnpm release-age` gate is restored for the Pi upgrade.

### Fixed

- Subagent depth is read from `session.facts` instead of a `cwdDepth` path
  heuristic, eliminating silent misrouting on forks.
- History rows are no longer stamped with the load time, so the sidebar shows
  the real last-activity timestamp.
- A prompt with no reply surfaces the real reason — model unavailable, hook
  decline, or abort.
- `one-shot` session handles close on completion, leaving no socket keepalive
  or zombie child processes.
- The scheduler no longer overwrites a user's `imRouting` forward routing when
  attaching a pin session.

### Removed

Five dead exports removed from the sidecar; the one retained export is
documented via `@internal` JSDoc and tracked by `knip`.

## [0.1.3] — 2026-09-04

Mermaid rendering, a WeCom channel, and an LLM dump switch.

### Added

- Mermaid fenced code blocks render as diagrams by default, with a header
  toggle to flip back to source.
- A WeCom aibot channel with a credential bind flow and a hardened reconnect
  lifecycle.
- An `llmDumpToFile` switch in the Debug tab that tees `[taco:llm]` lines to
  `$TACO_HOME/logs/llm-dump.log`.
- Plan-mode directives and the explorer subagent nudge models to emit
  `flowchart` / `sequenceDiagram` blocks for complex traces.

### Changed

The code-block language tag survives end-to-end through shiki via a
transformer, and `settings.write` fans out to every `SidecarServer` in the
daemon so updates reach the live child without a restart.

### Fixed

A stale-code daemon is reaped instead of reused, detected by a ping/pong
`sidecar_version` check, and the NSIS installer's preinstall hook kills any
leftover sidecar daemon before an upgrade.

## [0.1.2] — 2026-09-01

Fork-context subagents and config changes that apply without a restart.

### Added

- A `context: fork` subagent capability with frontmatter-driven hints.
- Agent tool hints derived from `AgentDefinition`; the reviewer builtin ships
  with `context: fork`.

### Changed

`AgentSpawner.prepareChildAttach()` is shared between the spawn and resume
paths, and the test suite is reorganized (dedupe and logger merged, checkpoint
store and manager merged, stale cases dropped).

### Fixed

- `mcp.*` mutations apply without a sidecar restart.
- A subagent's `parentInstructionsBlock` snapshot is replaced with a lazy
  thunk.
- `stderrTee` error listeners are removed on dispose.

## [0.1.1] — 2026-08-27

The first post-open-source releases: daemon mode, the scheduler, and desktop
auto-update.

### Added

- **Daemon mode** under launchd / schtasks, with a CLI `upgrade` command.
- **Scheduler and jobs**, with a Schedules UI in the desktop client.
- IM messages routed through pinned sessions.
- `sidecar.pid` upgraded to JSON, with reaping that honors the install id.
- Desktop auto-update via `tauri-plugin-updater`.

### Changed

- Chat UI polish: inline code, message outlines, a persisted sidebar.
- Desktop startup hardening: TCC prewarming, `EPERM` tolerated, a packaged CSP
  that allows WASM, a persisted workspace list.
- Sidecar reliability: cached login-shell `PATH`, Windows `atomicWrite` that
  tolerates `EPERM`, version-stamped outbound requests.
- Cross-platform stability: LF endings repo-wide and a pnpm lockfile stable
  across macOS and Windows.
- A scheduler and shared-layer refactor unifying RPC naming and hardening the
  job lifecycle; the debug daemon's `$TACO_HOME` is isolated from the shared
  install.

### Fixed

- Repeated "sidecar hello timeout" on `tauri:dev`, and the slow-start
  kill-restart loop.
- The reap path distinguishes own vs. foreign daemons, scopes wedged-daemon
  kills, and handles dev-mode launcher semantics.
- Windows onboarding, runtime, and window chrome; packaged binaries no longer
  pop a console window.
- Agent tool cards orphaned by process exit are cleaned up.

## [0.1.0] — 2026-08-13

First open-source release. The sidecar has been in active use for several
months; this is the version cut for the public release.

### Added — protocol

Initial wire contract: mandatory `initialize` handshake (v1.0) plus 54 RPC
methods across 14 namespaces and 20 push frames.

### Added — runtime

Initial runtime: multi-workspace / multi-session routing, dynamic tool
loading, subagents, plan mode, tasks, memory, permission broker, IM channels,
MCP integration, checkpoints, project context instructions, and IM workspace
policy.

### Added — clients

Initial clients: `@taco-ai/protocol`, `@taco-ai/shared`,
`@taco-ai/debug-console`, `@taco-ai/desktop` (Tauri 2 + React), and the
`examples/python-cli/` and `examples/node-tui/` examples.

### Added — infrastructure

Initial infrastructure: `$TACO_HOME` storage layout, `docs/` set (including
the auto-generated protocol doc), MIT-licensed npm packages
`@taco-ai/{protocol,shared,sidecar}`, and en + zh i18n in the desktop client.

### Security

Initial safe-config view, channel credential isolation, IM workspace FS tool
isolation, and per-cwd Tauri FS scoping.
