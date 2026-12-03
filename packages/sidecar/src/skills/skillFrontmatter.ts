/**
 * skillFrontmatter — sync YAML frontmatter parser for skill files.
 *
 * pi-agent-core's loadSourcedSkills discards extra frontmatter fields, so we
 * re-parse here. This deliberately uses the same `yaml` package and the same
 * fence/body rules as pi's loader; a document the runtime accepts must not
 * fail merely because the sidecar or editor reads it through another parser.
 */

import { readFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import type { Skill } from "../runtime/pi/types.ts";

export interface SkillFrontmatter {
    runAs?: "inline" | "subagent";
    allowedTools?: string[];
    model?: string;
    /**
     * One-line guidance for the model on when this skill should be invoked.
     * Shown in the system prompt's `<available_skills>` listing; if omitted,
     * only `description` is rendered.
     */
    whenToUse?: string;
    /**
     * When true, the skill must only be activated inline — running it inside
     * a subagent makes no sense (the subagent cannot dispatch tools back into
     * the parent session). `SkillTool` enforces this: a request to invoke an
     * `inlineOnly` skill in `subagent` mode returns an explicit error so the
     * model can correct the call instead of silently running the wrong shape.
     */
    inlineOnly?: boolean;
}

/**
 * Split a skill document the same way pi's loader does.
 *
 * The editor needs both halves: structured frontmatter for values a
 * line-oriented parser would mangle, and the body without its fence.
 */
export function parseSkillDocument(content: string): {
    frontmatter: Record<string, unknown>;
    body: string;
} {
    const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (!normalized.startsWith("---")) {
        return { frontmatter: {}, body: normalized };
    }
    const endIndex = normalized.indexOf("\n---", 3);
    if (endIndex === -1) {
        return { frontmatter: {}, body: normalized };
    }
    const parsed = parse(normalized.slice(4, endIndex));
    return {
        frontmatter: (parsed ?? {}) as Record<string, unknown>,
        body: normalized.slice(endIndex + 4).replace(/^\n/, ""),
    };
}

/**
 * Parse top-level YAML frontmatter from a markdown file.
 * Returns an empty object when no `---` block is present.
 */
export function parseYamlFrontmatter(content: string): Record<string, unknown> {
    return parseSkillDocument(content).frontmatter;
}

/** Render frontmatter and body in the format pi's loader reads. */
export function stringifySkillDocument(frontmatter: Record<string, unknown>, body: string): string {
    const yaml = stringify(frontmatter, { lineWidth: 0 }).trimEnd();
    return `---\n${yaml}\n---\n${body.trimEnd()}\n`;
}

// ── cache ─────────────────────────────────────────────────────────────────────

const frontmatterCache = new Map<string, SkillFrontmatter>();

/**
 * Drop every cached entry. Never happens on its own — `preloadSkillFrontmatter`
 * / `readSkillFrontmatter` only ever add to this map, they don't expire
 * anything. Call this before re-scanning skill directories on hot reload;
 * otherwise an edited SKILL.md's frontmatter (runAs, inlineOnly, allowedTools,
 * model) keeps serving the pre-edit value for the rest of the process
 * lifetime, even though the skill body itself was re-read.
 */
export function clearSkillFrontmatterCache(): void {
    frontmatterCache.clear();
}

/** Bulk-preload frontmatter for all loaded skills. Call once after loadSourcedSkills. */
export function preloadSkillFrontmatter(skills: Skill[]): void {
    for (const s of skills) {
        if (frontmatterCache.has(s.filePath)) continue;
        try {
            const content = readFileSync(s.filePath, "utf-8");
            frontmatterCache.set(
                s.filePath,
                (parseYamlFrontmatter(content) ?? {}) as SkillFrontmatter,
            );
        } catch {
            frontmatterCache.set(s.filePath, {});
        }
    }
}

/**
 * Read frontmatter from cache. Falls back to sync read only if preload wasn't
 * called (tests / edge cases).
 */
export function readSkillFrontmatter(filePath: string): SkillFrontmatter {
    const cached = frontmatterCache.get(filePath);
    if (cached) return cached;
    try {
        const content = readFileSync(filePath, "utf-8");
        const parsed = (parseYamlFrontmatter(content) ?? {}) as SkillFrontmatter;
        frontmatterCache.set(filePath, parsed);
        return parsed;
    } catch {
        frontmatterCache.set(filePath, {});
        return {};
    }
}
