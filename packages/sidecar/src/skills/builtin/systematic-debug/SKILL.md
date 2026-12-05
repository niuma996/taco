---
name: systematic-debug
description: Use when diagnosing a bug, failing test, crash, unexpected behavior, or performance regression before editing code.
whenToUse: Enforces reproduce → isolate → root cause → minimal fix → verify; skip for trivial typos.
runAs: inline
inlineOnly: true
metadata:
  version: "1.0.0"
---

# Systematic Debugging

Guessing and editing before you understand the failure creates layered bugs and wastes turns. Follow a disciplined diagnosis loop: **reproduce → isolate → hypothesize → fix → verify**.

## 1. Reproduce & Capture Evidence First

Before touching any source file:
- Run the exact failing test, command, or request to confirm the failure and read the full error/stack trace.
- If the bug cannot be reproduced directly (e.g. environment-only or intermittent), collect the concrete symptoms, logs, inputs, and recent git history (`git log -n 10 --oneline`, `git diff`) to anchor what changed.
- Do **not** edit code based on a paraphrased symptom when you can observe the real failure.

## 2. Isolate the Fault Boundary

Narrow where the defect lives before deciding how to fix it:
- Trace the failing path from entry point to failure site using `grep` / `read` (or dispatch an `explorer` subagent if the call chain spans multiple packages).
- Check recent changes touching the path (`git log -p -n 5 -- <file>`).
- Separate **symptom** from **root cause**: a null dereference in function B often starts with a missing invariant or stale state in function A.
- When multiple unrelated failures appear in disjoint subsystems, switch to `fan-out-agents` rather than chasing them serially.

## 3. Form a Falsifiable Hypothesis

State a single concrete hypothesis before editing:
- *"Because X happens at `file:line`, input Y produces Z instead of W."*
- If you have two competing hypotheses, run the cheapest check (read the relevant branch, add a focused test or temporary probe) to eliminate one — do not apply speculative fixes for both.
- If two consecutive attempts do not narrow the cause, stop patching and re-read the assumptions you haven't checked (config, env, caching, build artifacts, async ordering).

## 4. Apply the Minimal Root-Cause Fix

- Fix the root cause, not just the symptom (avoid silent `try/catch` swallowing, blind timeout bumps, or defensive masks that hide broken invariants).
- Add or update a regression test that fails before the fix and passes after it whenever the project has a test suite.
- Keep the diff tight: do not bundle unrelated refactors with a bug fix.

## 5. Verify After the Final Edit

- Re-run the exact failing reproduction command and confirm it passes.
- Run the affected test suite / typecheck / build.
- For high-risk fixes or subtle concurrency/boundary bugs, dispatch a `verification` subagent to probe edge cases independently.

## Anti-Rationalizations

- *"This one-line guard will probably fix it"* → Verify why the bad state occurred first.
- *"The test timed out, let me raise the timeout"* → Check for unresolved promises, deadlocks, or race conditions first.
- *"I only changed one line, no need to re-run"* → Always re-run after the final edit.

## Mode Constraint

This skill is **inline-only** (`inlineOnly: true`) so it runs in the main session and can coordinate `explorer` / `verification` subagents as needed.
