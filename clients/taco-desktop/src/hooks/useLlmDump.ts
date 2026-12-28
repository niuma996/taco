/**
 * Groups `[taco:llm]` stderr lines into one entry per LLM call.
 * Entries remain in memory and are capped at 200, dropping the oldest first.
 * Each payload header starts the next entry.
 */

import { useCallback, useEffect, useRef, useState } from "react";

const MAX_ENTRIES = 200;
const LLM_DUMP_PREFIX = "[taco:llm]";
const ENTRY_HEADER = "=== payload to model ===";

export interface LlmDumpEntry {
    /** One-based sequence number in push order, displayed in the header. */
    index: number;
    /** Wall-clock time when the entry was first observed, in epoch milliseconds. */
    timestamp: number;
    /** All stderr lines (prefix removed) for the LLM call, appended in arrival order. */
    lines: string[];
}

export interface UseLlmDump {
    entries: LlmDumpEntry[];
    epoch: number;
    push: (line: string) => void;
    clear: () => void;
}

export function useLlmDump(sessionKey: string | null = null): UseLlmDump {
    const [entries, setEntries] = useState<LlmDumpEntry[]>([]);
    const [epoch, setEpoch] = useState(0);
    // Monotonic index held in a ref so functional setEntries updates can read it safely.
    const nextIndexRef = useRef(1);

    const push = useCallback((rawLine: string) => {
        // Guard: only consume prefixed lines (callers are expected to filter).
        if (!rawLine.startsWith(LLM_DUMP_PREFIX)) return;
        // Strip the prefix and one leading space, then unescape sidecar's line-fold.
        const line = rawLine
            .slice(LLM_DUMP_PREFIX.length)
            .replace(/^ /, "")
            .replace(/\\r/g, "\r")
            .replace(/\\n/g, "\n");

        const isHeader = line === ENTRY_HEADER;

        // Critical: use functional setEntries. All lines for one LLM call arrive in
        // the same synchronous batch, before React re-renders, so only `prev` sees
        // earlier lines in that batch; reading state/ref would lose body lines and
        // let a later header overwrite an earlier entry.
        setEntries((prev) => {
            if (isHeader) {
                const entry: LlmDumpEntry = {
                    index: nextIndexRef.current++,
                    timestamp: Date.now(),
                    lines: [],
                };
                const next = [...prev, entry];
                if (next.length > MAX_ENTRIES) next.splice(0, next.length - MAX_ENTRIES);
                return next;
            }
            const last = prev[prev.length - 1];
            // Body line without a preceding header cannot be attributed; drop it.
            if (!last) return prev;
            // Immutable update: replace the last entry with a shallow copy plus the new line.
            const updated: LlmDumpEntry = { ...last, lines: [...last.lines, line] };
            return [...prev.slice(0, -1), updated];
        });
    }, []);

    const clear = useCallback(() => {
        nextIndexRef.current = 1;
        setEntries([]);
    }, []);

    // Reset the dump buffer and remount the dock when leaving a session.
    // The null → allocated-sid transition keeps it so a new session's first LLM
    // call stays visible instead of being wiped right after sending.
    const prevSessionKeyRef = useRef<string | null>(sessionKey);
    useEffect(() => {
        if (prevSessionKeyRef.current === sessionKey) return;
        const hadSession = prevSessionKeyRef.current !== null;
        prevSessionKeyRef.current = sessionKey;
        if (!hadSession) return;
        clear();
        setEpoch((n) => n + 1);
    }, [sessionKey, clear]);

    return { entries, epoch, push, clear };
}
