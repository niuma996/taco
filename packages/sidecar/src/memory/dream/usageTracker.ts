/**
 * Topic usage tracking — records when model opens topic file via read tool (injection into <memory> is not usage).
 * Writes to .dream/usage.json (never frontmatter, so never bumps updatedAt or reorders injection); read time drives staleness check.
 * Writes debounced/batched in memory (10 reads in one turn → one file write).
 */

import { basename, dirname, isAbsolute, resolve } from "node:path";
import { createLogger } from "../../lib/logger.ts";
import { recordTopicUsage } from "./dreamState.ts";

const log = createLogger("memory:usage");

const FLUSH_DELAY_MS = 5_000;

export interface TopicUsageTracker {
    /** Feed a `read` tool call's path; no-op unless it is a topic file. */
    noteRead(path: unknown): void;
    /** Write pending reads now (dispose, tests). */
    flush(): void;
}

export function createTopicUsageTracker(args: {
    readonly topicDir: string;
    /** Base for relative read paths, matching how the read tool resolves them. */
    readonly cwd: string;
    readonly now?: () => Date;
}): TopicUsageTracker {
    const topicDir = resolve(args.topicDir);
    const now = args.now ?? (() => new Date());
    let pending: Record<string, string> = {};
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = (): void => {
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
        const batch = pending;
        pending = {};
        if (Object.keys(batch).length === 0) return;
        try {
            recordTopicUsage(topicDir, batch);
        } catch (error) {
            // Losing a usage stamp only makes a topic look older; never fail the turn.
            log.warn(
                "failed to record topic usage:",
                error instanceof Error ? error.message : String(error),
            );
        }
    };

    return {
        noteRead(path) {
            if (typeof path !== "string" || !path.endsWith(".md")) return;
            const absolute = isAbsolute(path) ? resolve(path) : resolve(args.cwd, path);
            // Top-level topic files only; archive/ and .dream/ are not topics.
            if (dirname(absolute) !== topicDir) return;
            pending[basename(absolute, ".md")] = now().toISOString();
            if (!timer) {
                timer = setTimeout(flush, FLUSH_DELAY_MS);
                timer.unref?.();
            }
        },
        flush,
    };
}
