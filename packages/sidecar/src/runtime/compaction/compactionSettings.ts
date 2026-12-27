/**
 * compactionSettings — maps taco knobs (enabled, threshold) to pi CompactionSettings.
 * `thresholdRatio` drives pi's turn-boundary threshold check, `reserveTokens` bounds summary output budget and overflow headroom, `keepRecentTokens` sets retention, and `tokenEstimator: "cjk-aware"` aligns token accounting.
 * One derived instance shared across turn-boundary checks, `maybeCompact`, and the pin-aware hook.
 */

import type { CompactionSettings, Entry } from "../pi/types.ts";
import { DEFAULT_COMPACTION_SETTINGS, estimateTokens } from "../pi/values.ts";

/** Smallest summary output budget worth generating (0.8 x 4096 ~ 3.2k tokens). */
const MIN_RESERVE_TOKENS = 4096;

/** Floor for retained recent context, itself bounded by KEEP_CEILING_RATIO. */
const MIN_KEEP_RECENT_TOKENS = 4096;

/** Minimum retained messages before adaptive threshold/auto-compaction tightens keepRecentTokens. */
export const MIN_ADAPTIVE_AUTO_MESSAGES = 4;

/** Minimum compactable tokens before adaptive threshold/auto-compaction tightens keepRecentTokens. */
export const MIN_ADAPTIVE_AUTO_TOKENS = 4096;

/** Retain half the allowed budget so the next turn has room before re-triggering. */
const KEEP_RATIO = 0.5;

/** Retaining more than this share of the trigger point cannot compact anything. */
const KEEP_CEILING_RATIO = 0.8;

/**
 * Manual compact keeps this share of *current* usage, not of the auto-compact
 * trigger. Auto keep is `0.5 * window * threshold` (350k on a 1M/0.7 model);
 * applying that budget to a 112k conversation retains everything and commits
 * an empty summary. 0.3 of current usage still leaves a usable tail.
 */
const MANUAL_KEEP_RATIO = 0.3;

/** Context size at which auto-compaction fires — the user's threshold, verbatim. */
export function triggerTokens(contextWindow: number, threshold: number): number {
    return Math.floor(contextWindow * threshold);
}

/**
 * Derive the `CompactionSettings` for one model window. Pure — callers
 * re-derive on attach and whenever the threshold or model changes, rather than
 * caching a snapshot that would pin a stale window.
 */
export function deriveCompactionSettings(
    enabled: boolean,
    threshold: number,
    contextWindow: number,
): CompactionSettings {
    const thresholdRatio =
        Number.isFinite(threshold) && threshold > 0 && threshold <= 1 ? threshold : undefined;

    // No usable model window yet: keep pi's defaults rather than inventing
    // numbers. `enabled` still applies — it is a user toggle, not a window
    // property, and must reach pi's turn-boundary check either way.
    if (contextWindow <= 0) {
        return {
            ...DEFAULT_COMPACTION_SETTINGS,
            enabled,
            ...(thresholdRatio !== undefined ? { thresholdRatio } : {}),
            tokenEstimator: "cjk-aware",
        };
    }

    const trigger = triggerTokens(contextWindow, threshold);

    // `min` against pi's default caps the summary budget so a high threshold
    // cannot inflate it. The resulting overflow net (`ctx - reserve`) fires at
    // or after the user's threshold whenever `ctx * (1 - threshold)` is at
    // least MIN_RESERVE_TOKENS; below that, the inner `max` binds and the net
    // fires slightly early — the deliberate cost of never letting the summary
    // budget collapse on a small window.
    const reserveTokens = Math.min(
        DEFAULT_COMPACTION_SETTINGS.reserveTokens,
        Math.max(MIN_RESERVE_TOKENS, Math.floor(contextWindow * (1 - threshold))),
    );

    // The ceiling beats the floor on tiny windows, where a 4096 floor would
    // exceed the trigger point and turn every compaction into a no-op
    // (`prepareCompaction` cuts nothing, so `NothingToCompact`).
    const keepCeiling = Math.floor(trigger * KEEP_CEILING_RATIO);
    const keepRecentTokens = Math.max(
        1,
        Math.floor(trigger * KEEP_RATIO),
        Math.min(MIN_KEEP_RECENT_TOKENS, keepCeiling),
    );

    return {
        enabled,
        reserveTokens,
        keepRecentTokens,
        ...(thresholdRatio !== undefined ? { thresholdRatio } : {}),
        tokenEstimator: "cjk-aware",
    };
}

/**
 * manualKeepRecentTokens — manual compact keep = fraction of compactable messages' estimated tokens (`"cjk-aware"` scale matching `prepareCompaction` / `findCutPoint`, not `usage.totalTokens` which includes prompt/tools/cache accounting).
 * Omits auto 4096 floor (on 900-token session floor would keep 80% ceiling no-op); keep < estimatedTokens for estimatedTokens > 1.
 */
export function manualKeepRecentTokens(estimatedTokens: number): number {
    if (estimatedTokens <= 1) return 1;
    return Math.max(1, Math.floor(estimatedTokens * MANUAL_KEEP_RATIO));
}

/**
 * Total estimated tokens across the entries `prepareCompaction` / `findCutPoint`
 * actually scans. Uses pi's `estimateTokens(message, "cjk-aware")` over the same
 * window — `retainedTail` of the latest compaction plus every subsequent
 * `message` entry — so manual retention is on the exact same scale as the
 * cut-point accumulator.
 */
export function estimateCompactableTokens(entries: readonly Entry[]): number {
    if (entries.length === 0 || entries[entries.length - 1]?.type === "compaction") {
        return 0;
    }
    let prevCompactionIndex = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i]?.type === "compaction") {
            prevCompactionIndex = i;
            break;
        }
    }
    let total = 0;
    if (prevCompactionIndex >= 0) {
        const prev = entries[prevCompactionIndex];
        if (prev?.type === "compaction") {
            for (const message of prev.retainedTail) {
                total += estimateTokens(message, "cjk-aware");
            }
        }
    }
    for (let i = prevCompactionIndex + 1; i < entries.length; i++) {
        const entry = entries[i];
        if (entry?.type === "message") {
            total += estimateTokens(entry.message, "cjk-aware");
        }
    }
    return total;
}
