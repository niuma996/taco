/**
 * PinOnceConsumer — tracks pinOnce tag instances consumed in first compaction so context hooks skip re-injecting them.
 * Rebuilt on construction from past CompactionEntry.details.consumedPinOnceInstances (survives AttachedSession restart).
 * skill_body registers pinOnce (deduped by name); buildPinAwareCompactHook checks isConsumed() to retire pinned bodies after first compaction unless freshly invoked.
 */

import type { Entry } from "../pi/types.ts";

/** Persisted shape stored in `CompactionEntry.details`. */
interface PinOnceConsumedDetails {
    readonly consumedPinOnceInstances: readonly string[];
}

/** Read `consumedPinOnceInstances` from a CompactionEntry's details. */
function readConsumed(entry: Entry): readonly string[] {
    if (entry.type !== "compaction") return [];
    const details = (entry as { details?: unknown }).details as PinOnceConsumedDetails | undefined;
    return details?.consumedPinOnceInstances ?? [];
}

/**
 * Rebuild the full consumed set from session history.
 * Called once at AttachedSession construction time.
 */
function rebuildConsumedSet(entries: Entry[]): Set<string> {
    const consumed = new Set<string>();
    for (const entry of entries) {
        for (const id of readConsumed(entry)) {
            consumed.add(id);
        }
    }
    return consumed;
}

export class PinOnceConsumer {
    private readonly consumed: Set<string>;

    constructor(entries: Entry[] = []) {
        this.consumed = rebuildConsumedSet(entries);
    }

    /** True if this instanceId has already been consumed by a past compaction. */
    isConsumed(instanceId: string): boolean {
        return this.consumed.has(instanceId);
    }

    /**
     * Merge consumed instanceIds from the session's compaction entries into the
     * set. Called when a compaction completes (off pi's `compaction_end` event).
     */
    mergeConsumed(entries: Entry[]): void {
        for (const entry of entries) {
            for (const id of readConsumed(entry)) {
                this.consumed.add(id);
            }
        }
    }
}
