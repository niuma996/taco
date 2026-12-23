/**
 * Background subagent result file location — written to disk (notification carries path only so full text doesn't charge parent context).
 * Keyed by parent session so deleting parent dir reclaims all child results. Sibling of pi's <sessionsRoot>/<cwdSlug>/<ts>_<sid>.jsonl layout — outside repo.delete scope, so SessionRegistry.deleteSession removes whole <sid>/ directory.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { SessionId } from "@taco-ai/protocol";
import { createLogger } from "../../lib/logger.ts";

const log = createLogger("subagent:results");

/** `<sessionsRoot>/<parentSessionId>/subagent-results` */
export function subagentResultsDir(parentSessionId: SessionId, sessionsRoot: string): string {
    return join(sessionsRoot, parentSessionId, "subagent-results");
}

/**
 * settledSubagentResultIds — child session ids with a result file (written exactly at background child settle = only durable completion marker surviving restart).
 * Needed because background tool call reported ok at launch: history replay otherwise renders killed-mid-run child as completed. Outcome-agnostic (errored children also have file). Missing dir (never background-delegated) reads as empty [] rather than throwing.
 */
export async function settledSubagentResultIds(
    parentSessionId: SessionId,
    sessionsRoot: string,
): Promise<string[]> {
    try {
        const root = subagentResultsDir(parentSessionId, sessionsRoot);
        const entries = await readdir(root, { withFileTypes: true });
        const ids = entries
            .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
            .map((entry) => entry.name.slice(0, -".md".length));
        const runScoped = await Promise.all(
            entries
                .filter((entry) => entry.isDirectory())
                .map(async (entry) => {
                    const files = await readdir(join(root, entry.name)).catch((error: unknown) => {
                        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                            log.error("run-scoped result directory read failed", {
                                parentSessionId,
                                childSessionId: entry.name,
                                error: error instanceof Error ? error.message : String(error),
                            });
                        }
                        return [];
                    });
                    return files.some((name) => name.endsWith(".md")) ? entry.name : undefined;
                }),
        );
        return [...new Set([...ids, ...runScoped.filter((id): id is string => id !== undefined)])];
    } catch (err) {
        // ENOENT is the normal case — see the doc comment. Anything else
        // (EACCES, EMFILE, transient I/O) must be loud: downstream reads
        // "no result file" as "never settled", so a swallowed error would
        // mark every finished child of this parent as failed on replay.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            log.error("readdir failed; treating as no settled results", parentSessionId, err);
        }
        return [];
    }
}

/**
 * `<sessionsRoot>/<parentSessionId>/subagent-results/<subSessionId>.md`
 *
 * `.md` because the body is a subagent's final assistant text, which is
 * markdown by construction. No timestamp in the name: `subSessionId` is a
 * uuidv7 and a child settles exactly once, so the path is both unique and
 * idempotent — a retried delivery rewrites the same file instead of leaving a
 * second copy behind.
 */
export function subagentResultPath(
    parentSessionId: SessionId,
    subSessionId: SessionId,
    sessionsRoot: string,
    runId?: string,
): string {
    return runId
        ? join(subagentResultsDir(parentSessionId, sessionsRoot), subSessionId, `${runId}.md`)
        : join(subagentResultsDir(parentSessionId, sessionsRoot), `${subSessionId}.md`);
}
