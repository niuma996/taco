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
    let fence: string | undefined;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
        if (fenceMatch) {
            const marker = fenceMatch[1]?.[0];
            if (!fence) fence = marker;
            else if (fence === marker) fence = undefined;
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
