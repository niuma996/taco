---
name: fan-out-agents
description: Use when facing 2+ independent tasks without shared state or sequential dependencies that can be investigated or executed concurrently in one turn.
whenToUse: Dispatch parallel agent calls across disjoint domains; for multi-lens review of the same diff, use deep-review.
runAs: inline
inlineOnly: true
metadata:
  version: "1.1.0"
---

# Fan-Out Agents

## Overview

You delegate independent tasks to specialised subagents by issuing multiple `agent` tool calls in the **same assistant turn**. Each call spawns its own sub-session with an isolated tool whitelist; they run concurrently through the harness's parallel-execution path. You construct exactly what each subagent needs — they never inherit your session context or history, which keeps your main context free for coordination.

When you have multiple unrelated tasks (independent test failures, separate packages to explore, disjoint modules to edit or verify), handling them sequentially wastes turns. Each independent unit can run in parallel.

**Core principle:** dispatch one `agent` call per independent problem domain, all inside one turn. The harness runs them concurrently — your turn does not block on each one in series.

## When to Use

Decision rule:
1. Are there **2+ tasks**? If not, handle it inline or with one agent.
2. Are their domains **independent** (no shared root cause, no overlapping file writes, no shared mutable resource)? If related, investigate together first.
3. Do they all target the **same diff from different angles**? If yes, use `deep-review` instead — `fan-out-agents` is for disjoint domains.
4. Otherwise, fan out in **one turn**.

**Use when:**
- 2+ test files failing with different root causes
- Multiple subsystems or packages need parallel exploration, auditing, or independent edits
- Each task can be understood from a self-contained prompt without context from siblings
- No shared mutable state between subagents (disjoint files, ports, and fixtures)

**Don't use when:**
- Failures or tasks are related (fixing one may fix others — investigate together first)
- You need full-system context the subagent cannot reconstruct from a self-contained prompt
- Subagents would interfere with each other (editing the same files, racing on the same resource)
- The task is exploratory — you don't yet know what's broken or how to partition it

## The Pattern

### 1. Identify Independent Domains

Group failures by what's broken:
- File A tests: tool-approval flow
- File B tests: batch-completion behaviour
- File C tests: abort functionality

Each domain is independent — fixing the tool-approval flow does not affect abort tests.

### 2. Pick the Right `subagent_type`

Match the subagent type by capability, not by tool overlap. The harness enforces per-depth tool whitelists; pick the narrowest type that can finish the job:

- `explorer` — read-only search/tracing; **cannot modify files** (right for diagnosis, mapping callers, and codebase research)
- `implementer` — writable scoped worker; edits only the disjoint files assigned to it and runs targeted checks
- `verification` — adversarial tester; runs builds, tests, checks without modifying project files; returns PASS/FAIL/PARTIAL verdict
- `reviewer` — read-only code reviewer (for multi-lens review of the **same** change, prefer `deep-review`)

If no built-in matches, check `<available_agents>` in the system prompt — user-defined `.taco/agents/<name>.md` entries appear there too.

### 3. Compose Self-Contained Prompts

Each subagent gets:
- **Specific scope** — one file, one subsystem, one bug
- **Clear goal** — what "done" looks like
- **Constraints** — what they must NOT touch (other files, production code, etc.)
- **Expected output** — exact shape of the returned text

**Do not** assume the subagent knows anything about your conversation, the parent task, or sibling subagents. Each prompt is the only context they will see.

### 4. Dispatch in One Turn

Issue all `agent` calls in the same assistant message. The harness runs every tool call in one turn concurrently:

```text
agent(subagent_type=explorer, description="...", prompt="...")   # tc-1
agent(subagent_type=explorer, description="...", prompt="...")   # tc-2
agent(subagent_type=explorer, description="...", prompt="...")   # tc-3
# All three spawn concurrently. Your turn does not serialise them.
```

> **Important — prerequisites go in an earlier turn.** Calls in the same turn start together with no ordering between them. If the subagents need something done first (a `git diff` to paste in, a file written), do it in the **previous** turn — a prerequisite placed in the fan-out turn races the agents it was meant to feed.

> **Synchronous by default.** Omit `background` when you need all fan-out results before integrating. Use `background: true` only when the main session has unrelated work to continue while the subagents run.

### 5. Review and Integrate

When subagents return:
1. Read each summary — they are independent, treat them as parallel reports.
2. Verify fixes do not conflict (overlapping file edits, shared test fixtures).
3. Apply confirmed proposals in the parent session, or assign edits to an available agent that can write files. An explorer returns findings, not a patch.
4. Run checks appropriate to the integrated changes and project requirements. Use independent verification when needed; do not repeat passing checks without a relevant change or concern.

## Agent Prompt Structure

Good prompts are:

1. **Focused** — one clear problem domain.
2. **Self-contained** — all context the subagent needs to understand the problem.
3. **Specific about output** — what the subagent should return in `resultText`.

```markdown
Diagnose the 3 failing tests in `packages/sidecar/tests/tools/tools.agent.test.ts`. You are an explorer: do not modify files or run tests.

1. "should abort tool with partial output capture" — expects 'interrupted at' in message
2. "should handle mixed completed and aborted tools" — fast tool aborted instead of completed
3. "should properly track pendingToolCount" — expects 3 results but gets 0

These are timing / race-condition issues. Your task:

1. Read the test file and understand what each test verifies.
2. Identify the root cause — timing issues or actual bugs?
3. Propose the smallest correction, distinguishing a timing flaw, an implementation bug, and an outdated expectation. Cite the code supporting the diagnosis and say which runtime claims still need execution.

Do NOT just increase timeouts — find the real issue.

Return: the root cause, proposed changes with file:line references, and any remaining uncertainty for the parent to verify.
```

## Common Mistakes

**❌ Too broad:** "Fix all the failing tests" — subagent gets lost.
**✅ Specific:** "Diagnose `packages/sidecar/tests/tools/tools.agent.test.ts` and propose a correction" — focused scope for an explorer.

**❌ No context:** "Fix the race condition" — subagent does not know where.
**✅ Context:** paste the failing test names, expected vs actual values, the file path.

**❌ No constraints:** subagent may refactor everything.
**✅ Constraints:** "Read-only diagnosis; return a proposal for the parent to apply" for an explorer. Request edits only from a writable agent.

**❌ Vague output:** "Fix it" — you do not know what changed.
**✅ Specific:** "Return the root cause, supporting locations, and proposed correction" — concrete deliverable.

**❌ Putting a prerequisite in the fan-out turn:** an `edit` or `shell` call issued alongside three `agent` calls does not run first — all four start together, so the agents may read the file before the edit lands. Do the prerequisite in an earlier turn.

## When NOT to Use

**Related failures** — fixing one may fix others. Investigate together first.
**Need full context** — understanding requires the entire system in view.
**Exploratory debugging** — you do not yet know what is broken.
**Shared mutable state** — subagents would race on the same files, ports, env vars.

## Real Examples

### Example A — Independent test failures

**Scenario:** six test failures across three files after a refactor (`agent.test.ts`, `chatToAgent.test.ts`, `sessionSnapshot.test.ts`).

**Dispatch (all in one turn):**

```text
agent(subagent_type=explorer, description="diag agent.test.ts timing", prompt="...paste failing test names + paths...")
agent(subagent_type=explorer, description="diag chatToAgent batch", prompt="...paste failing test names + paths...")
agent(subagent_type=explorer, description="diag sessionSnapshot count", prompt="...paste failing test names + paths...")
```

**Integration:** review the independent diagnoses, apply confirmed corrections in the parent session (or delegate disjoint edits to `implementer`), and run the relevant checks.

### Example B — Parallel exploration or disjoint edits across packages

**Scenario:** migrating a config field across three independent packages (`packages/protocol`, `packages/sidecar`, `clients/taco-desktop`).

**Dispatch (all in one turn):**

```text
agent(subagent_type=explorer, description="map protocol config refs", prompt="List all references to ...")
agent(subagent_type=explorer, description="map sidecar config refs",  prompt="List all references to ...")
agent(subagent_type=explorer, description="map desktop config refs",  prompt="List all references to ...")
```

Once the file lists are confirmed disjoint, you can similarly dispatch `implementer` per package (only when files do not overlap), then run a shared build/test check in the parent session.

## Verification

After subagents return:

1. **Review each summary** — distinguish proposed changes from edits actually made.
2. **Check for conflicts** — do the proposals or writable agents' edits overlap or depend on one another?
3. **Verify the integrated result** — run the applicable checks and inspect their output; use a full suite when the scope or project requirements call for it.
4. **Inspect the diff** — check that the applied changes match the confirmed diagnosis.

## Mode Constraint

This skill is **inline-only**. It must be invoked through the `skill` tool's inline path so its body lands in your current context and guides the tool-call composition of the same turn. It must **not** be declared with `runAs: subagent` in its frontmatter — running it in a subagent would defeat the purpose, because the subagent would not have access to your session state and could not dispatch `agent` calls back into your session. If you see this skill executing inside a subagent, that is a misconfiguration; load it in the main session instead.
