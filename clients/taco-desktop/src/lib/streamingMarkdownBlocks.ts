/**
 * Streaming markdown block splitter.
 *
 * Splits live draft markdown into immutable completed prefix blocks (frozen via
 * React.memo) plus one trailing active block so token appends avoid re-parsing
 * the entire draft. Preserves multi-paragraph constructs whose semantics break
 * if split across separate Markdown roots: fenced code blocks, loose ordered or
 * unordered lists (`1. a\n\n2. b`), indented continuations, blockquotes, and
 * tables.
 */

const LIST_ITEM_RE = /^\s*(?:\d+[.)]|[-*+])\s/;
const CONTINUATION_RE = /^(?: {2,}|\t|\s*>|\s*\|)/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface OpenFence {
    readonly char: "`" | "~";
    readonly length: number;
}

/** Track CommonMark fenced code blocks (length, marker char, no info string on close). */
function updateFenceState(fence: OpenFence | undefined, line: string): OpenFence | undefined {
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
    const match = normalized.match(FENCE_RE);
    if (!match) return fence;
    const marker = match[1];
    const rest = match[2] ?? "";
    if (!marker) return fence;
    const char = marker[0] as "`" | "~";
    if (!fence) {
        // Inline triple-backtick spans (e.g. ```code```) are not opening fences.
        if (char === "`" && rest.includes("`")) return undefined;
        return { char, length: marker.length };
    }
    if (char === fence.char && marker.length >= fence.length && rest.trim().length === 0) {
        return undefined;
    }
    return fence;
}

/** Return true when `text` ends inside an unclosed fenced code block. */
export function hasUnclosedCodeFence(text: string): boolean {
    let fence: OpenFence | undefined;
    for (const line of text.split("\n")) {
        fence = updateFenceState(fence, line);
    }
    return fence !== undefined;
}

function nextNonEmptyLine(lines: readonly string[], from: number): string | undefined {
    for (let i = from; i < lines.length; i++) {
        const line = lines[i];
        if (line !== undefined && line.trim().length > 0) return line;
    }
    return undefined;
}

function shouldKeepJoined(prevBlock: readonly string[], nextLine: string | undefined): boolean {
    if (!nextLine) return true;
    if (CONTINUATION_RE.test(nextLine)) return true;
    if (LIST_ITEM_RE.test(nextLine)) {
        // Keep loose list items (`1. a\n\n2. b`) in one Markdown root so numbering stays intact.
        for (let i = prevBlock.length - 1; i >= 0; i--) {
            const line = prevBlock[i];
            if (line && LIST_ITEM_RE.test(line)) return true;
        }
    }
    return false;
}

export function splitStreamingMarkdownBlocks(text: string): {
    readonly completed: readonly string[];
    readonly tail: string;
} {
    const lines = text.split("\n");
    const completed: string[] = [];
    let buf: string[] = [];
    let fence: OpenFence | undefined;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const nextFence = updateFenceState(fence, line);
        if (nextFence !== fence) {
            fence = nextFence;
            buf.push(line);
            continue;
        }
        if (!fence && line.trim().length === 0 && buf.length > 0 && i < lines.length - 1) {
            const upcoming = nextNonEmptyLine(lines, i + 1);
            if (!shouldKeepJoined(buf, upcoming)) {
                completed.push(buf.join("\n"));
                buf = [];
                continue;
            }
        }
        buf.push(line);
    }

    return { completed, tail: buf.join("\n") };
}
