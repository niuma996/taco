/**
 * skillDiagnostics — maps loader warnings + dedupe collisions to skills.list wire shape (pure functions, no I/O; loading in server.ts).
 * Sources: pi loadSourcedSkills per-file issues (tagged with search root) and taco dedupeSkillsByNameWithDuplicates (pi doesn't dedupe so shadowing only observable there).
 * code typed as SkillDiagnosticCode (mirrors pi codes) so new upstream pi code fails typecheck rather than silently falling back to parse_failed.
 */

import type { SkillDiagnosticCode, SkillDiagnosticEntry } from "@taco-ai/protocol";
import type { SkillNameCollision } from "./dedupeSkills.ts";
import type { SkillFrontmatter } from "./skillFrontmatter.ts";

/**
 * The subset of pi's `SkillDiagnostic & { source }` this mapper needs. Declared
 * structurally rather than imported so a change to pi's optional fields does
 * not break the build here; `code` is the protocol enum so an out-of-band
 * pi code cannot sneak through unchecked.
 */
export interface LoaderSkillDiagnostic {
    code: SkillDiagnosticCode;
    message: string;
    path: string;
    source?: "builtin" | "user";
}

/** Map pi loader diagnostics to wire entries. */
export function mapLoaderDiagnostics(
    diagnostics: ReadonlyArray<LoaderSkillDiagnostic>,
): SkillDiagnosticEntry[] {
    return diagnostics.map((d) => ({
        code: d.code,
        message: d.message,
        path: d.path,
        ...(d.source !== undefined ? { source: d.source } : {}),
    }));
}

/** Map dedupe collisions to `duplicate_name` wire entries. */
export function mapDuplicateDiagnostics<T extends { name: string; filePath: string }>(
    duplicates: ReadonlyArray<SkillNameCollision<T>>,
): SkillDiagnosticEntry[] {
    return duplicates.map((dup) => ({
        code: "duplicate_name" as const,
        message:
            `Skill "${dup.name}" was ignored: another skill with the same name ` +
            `takes priority (${dup.keptFrom.filePath}).`,
        // `path` is the loser — it is the file the user needs to rename or
        // delete, which is the actionable one.
        path: dup.dropped.filePath,
        skillName: dup.name,
        shadowedBy: dup.keptFrom.filePath,
    }));
}

const VALID_RUN_AS = ["inline", "subagent"] as const;

/**
 * checkSkillFrontmatter — validates taco-private frontmatter keys pi ignores (runAs, inlineOnly, allowedTools, whenToUse) for already-loaded skills, emitting one diagnostic per problem (pi drops keys silently so bad values otherwise only fail at invocation).
 * Reads raw YAML fields as unknown and narrows (not typed shape); omits name/description/YAML errors (pi reports) and unknown_allowed_tool cross-check (tool names unknown at load).
 */
export function checkSkillFrontmatter(
    frontmatter: SkillFrontmatter,
    path: string,
): SkillDiagnosticEntry[] {
    const fm = frontmatter as Record<string, unknown>;
    const out: SkillDiagnosticEntry[] = [];

    const runAs = fm.runAs;
    if (runAs !== undefined && runAs !== "inline" && runAs !== "subagent") {
        out.push({
            code: "unknown_run_as",
            message: `\`runAs\` must be one of ${VALID_RUN_AS.join(" | ")}; got ${JSON.stringify(runAs)}.`,
            path,
        });
    }

    const inlineOnly = fm.inlineOnly;
    if (inlineOnly !== undefined && typeof inlineOnly !== "boolean") {
        out.push({
            code: "invalid_inline_only",
            message: `\`inlineOnly\` must be a boolean; got ${JSON.stringify(inlineOnly)}.`,
            path,
        });
    }

    // The contradiction skillTool rejects at call time: an inlineOnly skill
    // refuses subagent invocation, so this combination can never run.
    if (inlineOnly === true && runAs === "subagent") {
        out.push({
            code: "inline_only_conflict",
            message:
                "`inlineOnly: true` contradicts `runAs: subagent` — an inlineOnly skill refuses subagent invocation, so this skill could never run. Drop one of the two.",
            path,
        });
    }

    const allowedTools = fm.allowedTools;
    if (allowedTools !== undefined && !Array.isArray(allowedTools)) {
        out.push({
            code: "invalid_allowed_tools",
            message: `\`allowedTools\` must be an array of tool names; got ${JSON.stringify(allowedTools)}.`,
            path,
        });
    } else if (Array.isArray(allowedTools) && allowedTools.length === 0) {
        out.push({
            code: "empty_allowed_tools",
            message:
                "`allowedTools` is an empty list, which gives the subagent no tools at all. Omit the key to inherit the default toolset.",
            path,
        });
    }

    const whenToUse = fm.whenToUse;
    if (whenToUse !== undefined && typeof whenToUse !== "string") {
        out.push({
            code: "invalid_when_to_use",
            message: `\`whenToUse\` must be a one-line string; got ${JSON.stringify(whenToUse)}.`,
            path,
        });
    }

    return out;
}

/**
 * Minimal logger shape this module needs. Narrower than `lib/logger.ts`'s
 * `Logger` so tests can pass a tiny spy without faking the whole interface.
 */
export interface SkillDiagnosticLogger {
    info(msg: string): void;
    warn(msg: string): void;
}

export interface SkillDiagnosticsToLog {
    /** Output of `mapLoaderDiagnostics(loaded.diagnostics)` (pi's warnings). */
    loader: ReadonlyArray<SkillDiagnosticEntry>;
    /** Output of `checkSkillFrontmatter(...)` (taco-private frontmatter lints). */
    frontmatter: ReadonlyArray<SkillDiagnosticEntry>;
    /** Output of `mapDuplicateDiagnostics(deduped.duplicates)`. */
    duplicates: ReadonlyArray<SkillDiagnosticEntry>;
}

/**
 * Format one diagnostic as a single-line message for the daemon log.
 *
 * Kept as a pure helper so tests can pin the message shape and so server.ts
 * stays a thin caller.
 */
export function formatSkillDiagnosticMessage(d: SkillDiagnosticEntry): string {
    return `skill ${d.code} at ${d.path}: ${d.message}`;
}

/**
 * logSkillDiagnostics — logs one loadSkills pass diagnostics through info, NEVER warn (desktop turns warn stderr lines into toasts which would fire every boot/hot reload; users see issues in skills pane via skills.list diagnostics). Centralized level lets spy logger assert warn never called.
 */
export function logSkillDiagnostics(
    diagnostics: SkillDiagnosticsToLog,
    log: SkillDiagnosticLogger,
): void {
    for (const dup of diagnostics.duplicates) {
        log.info(
            `skill duplicate_name at ${dup.path}: "${dup.skillName ?? "<unknown>"}" ` +
                `shadowed by ${dup.shadowedBy ?? "<unknown>"}`,
        );
    }
    for (const d of diagnostics.loader) {
        log.info(formatSkillDiagnosticMessage(d));
    }
    for (const d of diagnostics.frontmatter) {
        log.info(formatSkillDiagnosticMessage(d));
    }
}
