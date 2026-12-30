import { tagWrap } from "../builder.ts";
import type { PinnedSegment } from "../types.ts";

/**
 * Build a text block with all pinned segments appended verbatim.
 * This is appended to the compression window tail, after the summary.
 */
export function buildPinnedTail(segments: ReadonlyArray<PinnedSegment>): string {
    if (segments.length === 0) return "";
    return [
        "\n\n",
        "=== PINNED (verbatim — do not paraphrase) ===",
        "",
        ...segments.map((s) => tagWrap(s.name as string, s.content, s.attrs)),
        "",
    ].join("\n");
}

/**
 * Additional-focus text for pi's summarization prompt. Lands at the end of
 * the seven-section template (`Additional focus: …`), not inside
 * `<conversation>` — the latter is serialized as session content.
 */
export function buildPinnedDirective(names: ReadonlyArray<string>): string | null {
    if (names.length === 0) return null;
    const listed = names.join(", ");
    return (
        `Pinned tag bodies (${listed}) are appended verbatim after this summary. ` +
        "Name those tags if they matter; do not quote, paraphrase, or summarize their contents."
    );
}

/**
 * Combine optional default focus instructions, caller-supplied
 * `customInstructions`, and the pin directive. Empty or whitespace-only parts
 * are ignored; undefined means pi skips `Additional focus` entirely.
 */
export function mergeCompactionInstructions(
    customInstructions: string | undefined,
    pinnedNames: ReadonlyArray<string>,
    defaultCompactionInstructions?: string,
): string | undefined {
    const parts = [
        defaultCompactionInstructions?.trim(),
        customInstructions?.trim(),
        buildPinnedDirective(pinnedNames),
    ].filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/**
 * Lightweight 1-line index for skills whose verbatim `<skill_body>` has expired
 * out of its active pin window. Lets the model know which skills were used
 * earlier and reload them via the Skill tool if the task resumes.
 */
export function buildRetiredSkillsNote(skillNames: ReadonlyArray<string>): string {
    if (skillNames.length === 0) return "";
    return `\n\nPreviously loaded skills (reload via Skill tool if needed): ${skillNames.join(", ")}`;
}
