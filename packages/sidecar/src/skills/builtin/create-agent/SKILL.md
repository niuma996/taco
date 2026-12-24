---
name: create-agent
description: Use when creating a custom agent definition, choosing its runtime (standard, claude-code, codex, acp), configuring tool whitelists or context mode, or troubleshooting an agent profile.
whenToUse: Covers agent .md frontmatter, read-only shell caveats, fork vs independent context, and directory precedence.
metadata:
  version: "1.0.0"
---

# Creating a Custom Agent

An agent definition is a single Markdown file (`<name>.md`) with YAML frontmatter and a system-prompt body. Name the file after the frontmatter `name` so it is easy to find.

## Where It Goes (Precedence & Write Grants)

Agents load from built-in definitions first, then user directories in order (last-wins by `name`):
1. `~/.claude/agents/`
2. `~/.pi/agents/`
3. `$TACO_HOME/agents/` (default `~/.taco/agents/`)
4. `<workspace>/.taco/agents/` (highest priority — overrides global and built-in agents of the same name)

**Default location:**
- In a local desktop main session outside plan mode, default to `$TACO_HOME/agents/<name>.md` for reusable personal agents, and use `<workspace>/.taco/agents/<name>.md` when the agent is bound to one repository's conventions.
- IM and subagent sessions do **not** have the global `$TACO_HOME/agents/` authoring grant — use `<workspace>/.taco/agents/` when a workspace is writable, or ask the user to create global agents from the desktop app.
- Before writing a global agent, check whether `<workspace>/.taco/agents/<name>.md` already exists — it would shadow the global copy in that workspace.

## Frontmatter Reference

Only `name` is required; all other keys are optional:

- `name` *(required)*: agent identifier used as `subagent_type` in the `agent` tool.
- `description`: metadata summary (fallback if `whenToUse` is omitted).
- `whenToUse`: one-line routing hint shown to the **parent** model in `<available_agents>`. Write it from the caller's perspective (when to dispatch this agent, what it can/cannot do, and what it returns).
- `tools`: YAML list of allowed tool names (e.g. `[read, grep, glob, write, edit, shell]`). Omit to inherit the parent's tools. Always use `shell` (not `bash` / `powershell`). Note that main-session-only tools (`agent`, `askUser`, `planEnter`, `planExit`, `worktreeStart`, `publishArtifact`) are always stripped from subagents. A whitelist also constrains deferred/tool loading: `addTools` may load only names on the list, and MCP tools (`mcp__<server>__<tool>`) are deferred by default unless always-loaded — an agent that should use one must list its full name, or omit `tools` (which inherits everything, including writers).
- `maxTurns`: integer cap (clamped to 500).
- `timeoutMinutes`: wall-clock timeout in minutes (clamped to 600).
- `context`: `"independent"` (default — starts blank, sees only the caller's prompt) or `"fork"` (also receives the parent conversation transcript; costs more context and only applies to `runtime: standard`).
- `runtime`: `"standard"` (default), `"claude-code"`, `"codex"`, or `"acp"`.
- `permissionMode`: for `claude-code` runtime (`auto`, `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions`, `inherit`).
- `cwd`: absolute path for `claude-code` runtime (omitted = calling workspace). Warn the user before setting `cwd` on a global agent, because every caller will run in that directory.
- `codex`: optional block for `codex` runtime (`model`, `cwd`, `sandbox`: `read-only | workspace-write | danger-full-access`, `approvalPolicy`: `untrusted | on-failure | on-request | never`).
- `acp`: optional block for `acp` runtime (`command` *(required)* — an executable serving the Agent Client Protocol over stdio, e.g. `your-agent` with `args: ["--acp"]`; plus `env`, `cwd`, `model`, `permissions`: `read-only | workspace-write | danger-full-access`, and `mcpServers`). ACP definitions live only in `$TACO_HOME/agents/` — the block names an arbitrary command, so workspace and associated directories must not carry one. The agent owns its toolset: `tools`, `permissionMode`, `maxTurns` and `context: fork` do not apply. The permission profile is a cooperative boundary answered on the agent's permission requests; it is not a sandbox.
- `fewShots`: optional list of `{ user, assistant }` pairs injected ahead of the body.

## Critical Design Rules

1. **Read-only shell caveat:** Only the built-in `explorer` and `reviewer` types receive the read-only shell broker. Any custom agent that includes `shell` in `tools` gets a **writable** shell. If you are building a read-only custom agent, **omit `shell`** from `tools` (use `[read, grep, glob]`).
2. **Pick `independent` over `fork` by default:** `independent` prevents the subagent from inheriting parent assumptions or rationalizations and uses far fewer tokens. Use `fork` only when the agent must judge work against the parent conversation's prior discussion.
3. **Define the output contract in the body:** A subagent returns only its final assistant message to the parent (intermediate tool calls are not returned). Specify the exact deliverable shape (e.g. `file:line` references, verdict line, or changed-files summary) and constrain peer tools (`chatToAgent` / `listAgentSessions`) if included.
4. **Stay narrow:** Give each agent one clear job and the smallest toolset that can accomplish it. If a workflow only needs instructions in the main session, write a skill (`create-skill`) instead of an agent.

## Example — Read-Only Security Auditor

```markdown
---
name: security-auditor
description: Read-only security reviewer focused on auth, secrets, and injection risks.
whenToUse: "Use when changes touch authentication, permissions, secrets, or untrusted input and need a focused read-only security audit. Returns ranked P0-P3 findings with file:line references."
tools: [read, grep, glob]
maxTurns: 80
timeoutMinutes: 45
context: independent
---

You are a read-only security auditor. Inspect only the files and paths specified by the caller (plus direct callers/callees needed to trace untrusted input).

Check for: auth/permission bypasses, secret leaks, path traversal, command/SQL injection, and unsafe deserialization.

Return findings ranked P0-P3 with `file:line`, one-sentence defect, concrete exploit/failure scenario, and a final `VERDICT: PASS` or `VERDICT: ISSUES FOUND` line.
```
