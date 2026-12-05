---
name: ship
description: Use when preparing finished work to commit, open a PR, or hand off — reviewing the diff, checking for stray files or secrets, running checks, and drafting the commit or PR.
whenToUse: Runs pre-ship diff/secret/test checks and drafts commit or PR text; only commits or pushes when asked.
runAs: inline
inlineOnly: true
metadata:
  version: "1.0.0"
---

# Ship Checklist

Prepare finished work cleanly before committing, pushing, or opening a pull request. Respect `<git_safety>` at every step: **never commit, push, force-push, or rewrite history unless the user explicitly asks.**

## 1. Inspect Working Tree & Diff

Run:
```text
git status --short
git diff --stat
git diff --cached --stat
```

Check for:
- **Unintended files**: untracked scratch files, debug logs, `.env` files, build artifacts that shouldn't be committed.
- **Out-of-scope edits**: accidental formatting churn or unrelated refactors.
- **Secrets / credentials**: API keys, tokens, private keys, hardcoded passwords, or internal URLs in the diff. If any appear, stop and remove them before proceeding.

## 2. Verify Before Shipping

- Run the project's applicable checks (tests, typecheck, linter/formatter, build) **after** the final edit.
- If a check cannot run or fails, report the exact failure — do not paper over it or claim checks passed.
- For large or risky diffs that haven't been reviewed yet, recommend (or run, if asked) `deep-review` before landing.

## 3. Draft Commit Message / PR Summary

Match the repository's existing commit style (`git log -n 10 --oneline`):
- **Commit message**: imperative, concise subject line focused on *why* and *what* (avoid vague subjects like "fix stuff" or "update"). Add a short body only when context or tradeoffs aren't obvious from the diff.
- **PR description** (when requested):
  - **Summary**: 2–4 bullets on what changed and why.
  - **Key files**: major touchpoints.
  - **Verification**: exact commands run and observed results (plus any known gaps).

## 4. Execute Only What Was Requested

- If the user asked to **prepare / draft**, present the checklist status and proposed commit/PR text and stop.
- If the user asked to **commit**, stage only the intended files (prefer explicit paths over `git add -A` when untracked files exist), commit, and confirm with `git status --short` and `git log -1 --stat`.
- If the user asked to **push** or open a PR, verify the current branch first (`git branch --show-current`) and never force-push a shared branch without explicit confirmation.

## Mode Constraint

This skill is **inline-only** (`inlineOnly: true`) because it inspects the active workspace state and coordinates directly with the user.
