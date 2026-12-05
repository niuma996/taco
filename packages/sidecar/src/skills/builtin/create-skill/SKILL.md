---
name: create-skill
description: Use when creating a new skill, adding scripts or reference files to one, editing an existing skill's behavior, or troubleshooting why a skill isn't loading or triggering.
whenToUse: Covers SKILL.md structure, scripts, frontmatter keys, and hot-reload debugging.
metadata:
  version: "1.1.0"
---

# Creating a skill

A skill is a `SKILL.md` plus optional supporting files. The runtime watches the skills directories, so saving is enough — no install step, no restart.

## Start here: what the model sees, and when

The `description` is always in context; the body is loaded only after invocation. So the description is a **trigger**, not a summary. A description that describes the procedure trains the model to act from the description and never read the body.

Keep `description` concise (≤ 220 chars): the system prompt truncates `description` at **250 characters**. If you want an extra routing or disambiguation hint, put it in the optional `whenToUse` frontmatter key (rendered separately with its own **120-character** budget).

```yaml
# Bad — summarizes the workflow (and risks truncation)
description: Reads the changelog, groups commits by type, writes release notes.

# Good — names the situations that should fire it
description: Use when drafting release notes, summarizing what shipped, or turning a commit range into a changelog entry.
whenToUse: Prefer over manual git log summaries when preparing a release or tag.
```

## Where it goes

Read the resolved paths off the `skill` tool's description rather than guessing — they depend on `TACO_HOME` and the workspace. In a local main session outside plan mode, default to the user-wide `$TACO_HOME/skills/` (typically `~/.taco/skills/`) for reusable personal skills, and use `<workspace>/.taco/skills/` for project-specific skills (or in IM/subagent sessions, which do not have the global authoring grant).

The directory name should equal `name` in the frontmatter — a mismatch doesn't drop the skill, but it surfaces as an `invalid_metadata` diagnostic, and the skill falls back to the directory name when `name` is absent. What actually drops a skill is a missing or empty `description`.

## Layout for a skill with scripts

```
release-notes/
├── SKILL.md
├── references/
│   └── format.md          # loaded on demand, keeps SKILL.md small
└── scripts/
    └── collect.py         # deterministic work, not model work
```

The loader reads exactly one `SKILL.md` per directory and stops descending once it finds one, so `scripts/` and `references/` are never mistaken for skills. Name them anything; only `SKILL.md` is special.

**Reference supporting files by relative path** (`scripts/collect.py`). The runtime tells the model the skill's own location, so relative paths resolve without you hardcoding an absolute path that breaks on another machine.

### What belongs in a script vs. in the body

Put it in a script when the work is deterministic and the model would only be transcribing: parsing a file format, computing a diff, validating a schema, calling an API with fixed logic. Scripts do not consume context and cannot drift.

Keep it in the body when the work requires judgment: deciding what matters, phrasing something, choosing between approaches.

A skill that says "read every file in src/ and summarize" burns context. A skill that says "run `scripts/collect.py` and interpret the output" does not.

### Making scripts actually runnable

Say which interpreter and where to run from, because the model has to construct a real command:

```markdown
Run from the skill directory:
`python3 scripts/collect.py --since HEAD~20`

Outputs JSON on stdout: `{"commits": [...], "range": "..."}`.
```

Document the output shape. Otherwise the model guesses at parsing and misreads failures.

Scripts execute through the `shell` tool. If a skill declares `allowedTools`, that list is a **filter** — omit `shell` and the scripts silently become unrunnable. Simplest correct choice: don't set `allowedTools` at all, and the skill inherits the normal toolset.

## Two execution modes, one asymmetry that matters

By default a skill runs **inline**: its body is injected into the current session, so it sees your conversation and can use the full toolset.

With `runAs: subagent`, the body becomes a fresh session's prompt. Cleaner for big mechanical jobs, but the subagent starts with no conversation context and cannot invoke skills itself. Reach for it when the skill is self-contained and verbose; stay inline otherwise.

If a skill only makes sense inline — because it needs to see the conversation, or dispatches subagents of its own — mark it `inlineOnly: true` so a subagent invocation fails loudly instead of running a broken shape.

When a caller passes `args` to the `skill` tool, any `$ARGUMENTS` placeholder in the body is replaced with `args` (otherwise `args` is appended). Use `$ARGUMENTS` if your skill accepts a target path, branch, or query.

## The loop

1. Write the description first. That is what determines whether the skill ever fires.
2. Write the body. Push deterministic work into `scripts/`, long reference material into `references/`.
3. Save. Reload is automatic (~300ms) — no restart.
4. Check what loaded. The user sees `skills.list` diagnostics rendered in the desktop app's skills pane — YAML that didn't parse, a same-name skill shadowing yours, or a bad frontmatter value — and the sidecar also logs them. If you're running this, you can't call `skills.list` yourself (it's an RPC, not a tool), so check the sidecar log or ask the user what the pane shows. Read the diagnostic before re-reading your file.
5. Invoke it with the `skill` tool. Run any scripts end to end — a script that fails on a real path is the most common defect, and it never shows up until you run it.
6. Watch a couple of real uses and tighten what the model got wrong. Reload is fast enough to iterate in one sitting.

## When it doesn't fire

The skill loaded (it's in `skills.list` with no diagnostics) but the model never reaches for it. That's a description problem, not a body problem: it doesn't name the situation the user is actually in. Rewrite it around the user's symptoms and vocabulary, not your internal name for the task.
