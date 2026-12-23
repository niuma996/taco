/**
 * Render skill locations from the same sources used by the loader so the
 * model's authoring guidance cannot drift from the scan order. Also describe
 * taco-specific frontmatter that pi's loader does not expose to the model.
 */

import {
    resolveSkillDirs,
    resolveWorkspaceConfigSources,
    type WorkspaceConfigSources,
} from "../config/workspaceConfigSources.ts";
import { escapeTagText, tagWrap } from "../tags/xmlTag.ts";

/**
 * Renders skill-authoring guidance (where to place a new skill + taco frontmatter keys); always non-empty (guidance is about mechanism, not listing, useful even with zero skills).
 * cwd should be executionCwd not sessionCwd (IM session storage vs scratch/execution diverge; source resolver scans execution location).
 */
export function formatSkillAuthoringGuidance(
    cwd: string,
    sources?: WorkspaceConfigSources,
): string {
    const dirs = resolveSkillDirs(sources ?? resolveWorkspaceConfigSources(cwd));
    const userLocations: string[] = [];
    const associatedLocations: string[] = [];
    let builtin: string | undefined;
    for (const dir of dirs) {
        switch (dir.source) {
            case "user":
                // The associated layer is listed separately: it is a directory
                // the user explicitly granted this workspace, not a generic
                // search location.
                if (dir.scope === "associated") associatedLocations.push(dir.path);
                else userLocations.push(dir.path);
                break;
            case "builtin":
                builtin = dir.path;
                break;
            default: {
                // Exhaustiveness check: SkillDirInput.source is a 2-value union
                // today. Adding a third value without handling it here fails
                // this assignment at compile time instead of silently
                // dropping the new dir from both `writable` and the
                // read-only callout below.
                const _exhaustive: never = dir.source;
                return _exhaustive;
            }
        }
    }

    const lines = [
        "Skill search locations (checked in order, first match by name wins):",
        ...userLocations.map((p, i) => `  ${i + 1}. ${escapeTagText(p)}`),
        "Search locations are not write grants. In a local main session outside plan mode, default to " +
            "$TACO_HOME/skills/<name>/SKILL.md for reusable personal skills, and use .taco/skills/<name>/SKILL.md " +
            "for project-specific skills. Other user search locations are writable only when already within the " +
            "workspace or its associated directories. IM and subagent sessions do not receive the global authoring " +
            "grant (use .taco/skills/ when a workspace is writable). Follow plan-mode restrictions and runtime refusals.",
    ];
    if (associatedLocations.length > 0) {
        lines.push(
            "This workspace was granted these directories, so their skills and agents are part of its configuration:",
            ...associatedLocations.map((p) => `  - ${escapeTagText(p)}`),
        );
    }
    if (builtin) {
        lines.push(
            `Do not write to ${escapeTagText(builtin)} — it ships with the runtime and is read-only (upgrades overwrite it).`,
        );
    }
    lines.push(
        "",
        "SKILL.md needs YAML frontmatter with at least `name` and `description`. The runtime also reads " +
            "these runtime-specific keys, which a generic skill-authoring guide will not mention:",
        '  - runAs: "inline" | "subagent" (default "inline"). inline injects the body into the current ' +
            "session; subagent runs it in a sandboxed child session.",
        "  - inlineOnly: true — refuses subagent-mode invocation. Required for any skill whose body " +
            "instructs the model to call tools that only make sense in the calling session (e.g. dispatching " +
            "more `agent` calls) — a subagent cannot route those back to the parent.",
        "  - allowedTools: string[] — restricts the toolset for subagent mode.",
        "  - model: string — overrides the model for subagent mode.",
        "  - whenToUse: string — a one-line hint shown in the system prompt's skill listing so the model " +
            "knows when to invoke this skill rather than guessing from `description` alone.",
        "Changes to SKILL.md in these user skill directories take effect automatically shortly after " +
            "saving. An already-open session can invoke a new or changed skill by name, but start a new " +
            "session before expecting <available_skills> to list a newly-created skill.",
    );
    return tagWrap("skill_authoring", lines.join("\n"));
}
