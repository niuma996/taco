---
name: plan-work
description: Use when starting a multi-file feature, risky refactor, or ambiguous change that needs exploration, an approved plan, and structured execution.
whenToUse: Coordinates explorer, planEnter/planExit, optional worktreeStart, task tracking, and verification.
runAs: inline
inlineOnly: true
metadata:
  version: "1.0.0"
---

# Plan & Execute Work

Use this workflow when a task is too large, ambiguous, or risky to edit immediately. It chains the runtime's native planning, isolation, delegation, and verification primitives into one clean loop.

Skip this skill for trivial one-file fixes, simple questions, or fully specified tiny edits.

## Phase 1 — Explore & Align

1. **Enter plan mode** with `planEnter` when the task needs user sign-off on design or scope (available in local main sessions).
2. **Map the codebase** before proposing anything: use `glob`/`grep`/`read`, or dispatch `explorer` subagents in parallel if the change spans multiple packages or layers.
3. **Resolve genuine ambiguities** with the user (via `askUser` where available — it also reaches IM chats as text — or plain text) — only ask about real design/scope choices, not details you can infer from the code.

## Phase 2 — Write an Implementable Plan

Write the plan to `.taco/plans/<slug>.md` (while in plan mode) with:
- **Goal & non-goals** — what is in scope and explicitly out of scope.
- **Affected files & contracts** — exact paths, interfaces, or data shapes changing.
- **Ordered steps** — small, verifiable milestones with clear dependencies.
- **Verification plan** — exact commands/tests that prove the work is done.

Call `planExit` and wait for user approval before modifying project files.

## Phase 3 — Choose Execution Topology

Once approved, pick the lightest execution mode that fits the risk:
- **Direct in current workspace**: default for cohesive, medium-sized changes.
- **Isolated worktree** (`worktreeStart`): use for high-risk refactors, long-running feature branches, or when the user asks for isolation (hands off to a clean linked worktree session; do not duplicate edits in the source session).
- **Parallel subagents** (`fan-out-agents` + `implementer`): use only when approved steps touch **strictly disjoint** files/packages. Never run two `implementer` agents on overlapping files.

For 3+ multi-step milestones, track progress with `taskCreate` / `taskUpdate` (or `todoWrite`) so progress stays visible across turns.

## Phase 4 — Implement & Verify

1. Execute step by step, keeping each edit minimal and consistent with surrounding conventions.
2. Run targeted checks as you go; avoid leaving broken intermediate states.
3. After all steps are complete:
   - Run the full relevant checks (tests, typecheck, build) — or delegate independent checking to `verification`.
   - For large or high-blast-radius changes, run `deep-review` before declaring done.
4. Report what changed (`file:line`), what was verified (actual command outcomes), and any follow-ups.

## Mode Constraint

This skill is **inline-only** (`inlineOnly: true`): `planEnter`, `planExit`, `worktreeStart`, and `agent` are main-session-only tools.
