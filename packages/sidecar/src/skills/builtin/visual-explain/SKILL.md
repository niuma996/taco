---
name: visual-explain
description: Use when explaining complex architecture, multi-module call chains, or large codebase flows visually, or when the user asks for an interactive walkthrough, diagram, or visual report.
whenToUse: Creates a self-contained HTML artifact in the session staging dir; skip for simple lookups where text or Mermaid fits.
runAs: inline
inlineOnly: true
metadata:
  version: "1.0.0"
---

# Visual Explanation & Interactive Walkthrough

Use this skill when prose alone makes a multi-module architecture, call chain, or codebase exploration hard to follow, and an interactive static HTML page rendered inline in chat will communicate it much faster.

## 1. Decide: Text / Mermaid vs. Interactive HTML

- **Stay with concise text + Mermaid** when the answer is a scoped lookup, a single file/function, or a straightforward linear flow (desktop already renders Mermaid blocks natively).
- **Build an interactive HTML artifact** when the exploration has multiple dimensions that benefit from user-driven navigation:
  - multi-layer call chains or cross-package architecture maps (collapsible trees, click-to-inspect details);
  - multiple views over the same system (tabs for Overview / Data Flow / File Map / Edge Cases);
  - large symbol/module inventories (instant search/filter, grouping by subsystem);
  - side-by-side comparisons (before vs. after, protocol states, permission boundaries).

## 2. Gather Verified Facts First

- Inspect the codebase with `read`/`grep`/`glob` or dispatch `explorer` subagents (in parallel via `fan-out-agents` for multi-package systems).
- Ground every node, call edge, and summary in code you actually read, citing exact `file:line` references. Never invent symbols or paths to make a diagram look fuller.

## 3. Author in the Session Staging Directory

Write the deliverable inside the session-private `<artifact_staging>` directory so you **never pollute the user's git working tree** (and so it works even during read-only plan mode):
- **Single-file HTML** (default): `<artifact_staging>/<topic>.html` — self-contained HTML with inline `<style>` and `<script>`.
- **Multi-file static bundle** (when splitting JS/CSS improves clarity): `<artifact_staging>/<topic>/index.html` plus relative `./index.js` / `./style.css`. Desktop renders any directory artifact with a top-level `index.html` directly inside an iframe.

## 4. HTML Engineering Constraints

- **Strictly self-contained**: zero external CDN links (no unpkg, jsdelivr, Google Fonts, external scripts, or remote images). Everything must work offline inside `<iframe sandbox="allow-scripts">`.
- **Designed for embedded chat viewport**: assume ~600–800px width and ~420px initial height (with clean vertical scrolling and expand-to-modal support). Put the core summary or interactive diagram immediately above the fold — no giant hero banners.
- **High information density, clean styling**: crisp typography, clear visual hierarchy, high contrast, subtle borders, monospace badges for `file:line` citations. Prefer inline `<svg>` for structured diagrams and lightweight vanilla JS for tabs, collapsible sections, node selection details, and search filters.
- **Keep interactions purposeful**: every button, tab, or clickable node must reveal real codebase details (exact paths, contracts, invariants) — no decorative animations or dead controls.

## 5. Publish & Summarize

1. Call `publishArtifact` with the file or directory path inside `<artifact_staging>` and a clear `title`.
2. In your reply, give a tight 3–5 bullet executive summary of the key takeaways so the conversation stays readable even without expanding the page.

## Mode Constraint

This skill is **inline-only** (`inlineOnly: true`): it coordinates `explorer` subagents and calls `publishArtifact`, which are main-session-only tools.
