/**
 * sessionQuestions — extracts user-typed messages from pi JSONL using TUI visibility policy (strips hidden tags wrapping synthetic user messages like askUser answers/subagent notices and drops empty remainder; per-request context tags never persisted).
 * Append-only file scan intentionally includes compacted-away and abandoned-branch entries (user did ask them).
 */

import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { harnessContext } from "../../lib/harnessContext.ts";
import { applyTuiVisibilityToContent } from "../../tags/index.ts";
import { NodeExecutionEnv } from "../pi/node.ts";
import type { ImageContent, TextContent } from "../pi/types.ts";
import { scanJsonlSessionMessages } from "../pi/values.ts";

export interface UserQuestion {
    /** Epoch milliseconds. */
    readonly at: number;
    readonly text: string;
}

function parseMessageTimestamp(record: {
    type?: unknown;
    timestamp?: unknown;
}): number | undefined {
    if (record.type !== "message") return undefined;
    const raw = record.timestamp;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
    if (typeof raw === "string") {
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
}

function visibleUserText(content: unknown): string | undefined {
    if (typeof content !== "string" && !Array.isArray(content)) return undefined;
    const visible = applyTuiVisibilityToContent(content as string | (TextContent | ImageContent)[]);
    const text = (
        typeof visible === "string"
            ? visible
            : visible
                  .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
                  .map((b) => b.text)
                  .join("\n")
    ).trim();
    return text.length > 0 ? text : undefined;
}

/**
 * The visible user text of one parsed JSONL record, or undefined when the
 * record is not a user message or nothing user-typed remains.
 *
 * v4 entries: `{kind:"entry", type:"message", timestamp, message:{role, content}}`.
 * v3 records: `{type:"message", timestamp:"<ISO>", message:{role, content}}`.
 */
export function userQuestionFromRecord(record: unknown): UserQuestion | undefined {
    if (record === null || typeof record !== "object") return undefined;
    const rec = record as { type?: unknown; timestamp?: unknown; message?: unknown };
    const at = parseMessageTimestamp(rec);
    if (at === undefined) return undefined;
    const msg = rec.message as { role?: unknown; content?: unknown } | undefined;
    if (msg?.role !== "user") return undefined;
    const text = visibleUserText(msg.content);
    return text !== undefined ? { at, text } : undefined;
}

/** Every user question in one session file, oldest first. */
export async function readUserQuestionsFromDisk(path: string): Promise<UserQuestion[]> {
    const scanned = await scanJsonlSessionMessages(
        new NodeExecutionEnv({ cwd: dirname(path) }),
        path,
        { role: "user" },
        harnessContext,
    );
    const questions: UserQuestion[] = [];
    for (const item of scanned) {
        if (item.message.role !== "user") continue;
        const text = visibleUserText(item.message.content);
        if (text !== undefined) questions.push({ at: item.timestamp, text });
    }
    return questions.sort((a, b) => a.at - b.at);
}

/**
 * Per-file cache keyed by (mtime, size). Kept apart from SessionRegistry's
 * list caches on purpose: those are dropped after every prompt, and a full
 * re-read of every transcript per search is exactly what this avoids.
 */
export class UserQuestionCache {
    private readonly entries = new Map<
        string,
        { mtimeMs: number; size: number; questions: UserQuestion[] }
    >();

    async read(path: string): Promise<UserQuestion[]> {
        const st = await stat(path);
        const hit = this.entries.get(path);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.questions;
        const questions = await readUserQuestionsFromDisk(path);
        this.entries.set(path, { mtimeMs: st.mtimeMs, size: st.size, questions });
        return questions;
    }

    /** Drop entries for files no longer listed, so deleted sessions do not pin memory. */
    retainOnly(paths: ReadonlySet<string>): void {
        for (const key of this.entries.keys()) {
            if (!paths.has(key)) this.entries.delete(key);
        }
    }
}
