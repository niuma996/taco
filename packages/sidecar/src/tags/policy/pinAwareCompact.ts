/**
 * pinAwareCompact hook (session_before_compact) — extract+strip pin segments → summarizeCompaction (pin directives in customInstructions, rolling chunks, parallel split-turn) → extended file ops + verbatim pin tail + retired-skill reload index. Throws fall back to harness default.
 * Retention not decided here — uses shared CompactionSettings pushed by CompactionController.syncSettings() so cuts match pi turn-boundary check.
 */

import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import {
    MIN_ADAPTIVE_AUTO_MESSAGES,
    MIN_ADAPTIVE_AUTO_TOKENS,
    manualKeepRecentTokens,
} from "../../runtime/compaction/compactionSettings.ts";
import {
    NO_MESSAGES_TO_SUMMARIZE,
    summarizeCompaction,
} from "../../runtime/compaction/compactionSummarizer.ts";
import type { PinOnceConsumer } from "../../runtime/compaction/pinOnceConsumer.ts";
import type {
    AgentMessage,
    CompactionPreparation,
    CompactResult,
    Entry,
    JsonValue,
    Model,
    Models,
    RetryPolicy,
} from "../../runtime/pi/types.ts";
import {
    type compact as defaultCompact,
    estimateCjkAwareTokens,
    estimateTokens,
    prepareCompaction,
} from "../../runtime/pi/values.ts";
import { extractAndStripPinned } from "../extractors.ts";
import { findBalancedTagsSkippingFences } from "../fenceAware.ts";
import { tagRegistry } from "../registry.ts";
import type { PinnedSegment } from "../types.ts";
import {
    buildPinnedTail,
    buildRetiredSkillsNote,
    mergeCompactionInstructions,
} from "./compression.ts";
import { extractExtendedFileOps } from "./extendedFileOps.ts";
import { stripRanges } from "./textRanges.ts";

const log = createLogger("taco:pin-aware-compact");

/** Persisted details shape on a CompactionEntry. Extends pi's `details`. */
interface PinAwareCompactionDetails {
    readonly readFiles: string[];
    readonly modifiedFiles: string[];
    /** pinOnce instanceIds consumed in this compaction — prevents re-injection. */
    readonly consumedPinOnceInstances: readonly string[];
}

/** Read a string[] field from pi's loose-typed `details`, falling back to [].
 *  pi-agent-core types `CompactResult.details` as `unknown`; the helpers below
 *  apply the same `readFiles` / `modifiedFiles` shape on top. */
function detailList(details: unknown, key: "readFiles" | "modifiedFiles"): string[] {
    const v = (details as { [k: string]: unknown } | undefined)?.[key];
    return Array.isArray(v) ? v : [];
}

// ─── helpers ────────────────────────────────────────────────────────────────

/** Return only the messages that have a string or block-array `content`
 *  field, filtering custom variants gracefully. */
function collectTextMessages(prep: CompactionPreparation): AgentMessage[] {
    const out: AgentMessage[] = [];
    for (const m of prep.messagesToSummarize) {
        const c = (m as { content?: unknown }).content;
        if (typeof c === "string" || Array.isArray(c)) out.push(m);
    }
    for (const m of prep.turnPrefixMessages) {
        const c = (m as { content?: unknown }).content;
        if (typeof c === "string" || Array.isArray(c)) out.push(m);
    }
    return out;
}

/** Merge two sorted-preferred lists, dedup keeping first occurrence. */
function uniqueMerge(a: string[], b: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const x of a) {
        if (!seen.has(x)) {
            seen.add(x);
            out.push(x);
        }
    }
    for (const x of b) {
        if (!seen.has(x)) {
            seen.add(x);
            out.push(x);
        }
    }
    return out;
}

// ─── pin extraction over a preparation ──────────────────────────────────────

interface PinExtraction {
    readonly pinned: PinnedSegment[];
    readonly stripped: CompactionPreparation;
}

function applyPinExtraction(prep: CompactionPreparation): PinExtraction {
    // extractAndStripPinned's `M extends { content: unknown }` constraint
    // excludes non-text `AgentMessage` variants (e.g. `BashExecutionMessage`);
    // we cast through unknown and narrow via `collectTextMessages` for steps
    // that need a content field.
    const main = extractAndStripPinned(
        prep.messagesToSummarize as unknown as Array<{
            content: unknown;
        }>,
    );
    const prefix = extractAndStripPinned(
        prep.turnPrefixMessages as unknown as Array<{
            content: unknown;
        }>,
    );
    const pinned = [...main.pinned, ...prefix.pinned];
    return {
        pinned,
        stripped: {
            ...prep,
            messagesToSummarize: main.strippedMessages as unknown as AgentMessage[],
            turnPrefixMessages: prefix.strippedMessages as unknown as AgentMessage[],
        },
    };
}

const PINNED_HEADER_RE = /\n*=== PINNED \(verbatim — do not paraphrase\) ===\s*$/;

/**
 * Strip retired `<skill_body name="…">` blocks from `previousSummary` (where a
 * prior compaction's verbatim pin tail lives) so they are neither re-fed into
 * the next summary nor silently dropped without an index entry.
 */
function stripRetiredSkillsFromPreviousSummary(
    previousSummary: string | undefined,
    isFreshlyInvoked: ((name: string) => boolean) | undefined,
): { summary: string | undefined; retiredNames: string[] } {
    if (!previousSummary?.includes("<skill_body")) {
        return { summary: previousSummary, retiredNames: [] };
    }
    const matches = findBalancedTagsSkippingFences(previousSummary, "skill_body");
    if (matches.length === 0) {
        return { summary: previousSummary, retiredNames: [] };
    }
    const ranges: Array<readonly [number, number]> = [];
    const retiredNames: string[] = [];
    for (const m of matches) {
        const name = m.attrs.name;
        if (name && isFreshlyInvoked?.(name)) continue;
        ranges.push(m.range);
        if (name && !retiredNames.includes(name)) {
            retiredNames.push(name);
        }
    }
    if (ranges.length === 0) {
        return { summary: previousSummary, retiredNames: [] };
    }
    const cleaned = stripRanges(previousSummary, ranges).replace(PINNED_HEADER_RE, "").trimEnd();
    return { summary: cleaned || undefined, retiredNames };
}

// ─── hook factory ───────────────────────────────────────────────────────────

export interface PinAwareCompactHookOptions {
    readonly models: Models;
    /**
     * Lazy model lookup. Async because pi 0.85 reads the model off the lane;
     * resolves to `undefined` when the lane has no model configured, in which
     * case the hook declines and pi's default compaction runs.
     */
    // biome-ignore lint/suspicious/noExplicitAny: pi's Model is generic over its Api.
    readonly getModel: () => Promise<Model<any> | undefined>;
    /**
     * Retry policy for the summarization call. pi's own path retries with the
     * lane's policy, so the hook must match it: without retries here, a single
     * transient provider error makes this hook return `undefined`, and pi then
     * regenerates the summary on its default path — silently without the pin
     * handling, which is the whole reason this hook exists.
     */
    readonly getRetryPolicy: () => Promise<RetryPolicy>;
    /**
     * Summarization entry. Production uses taco's `summarizeCompaction`; tests
     * inject a stub so the `customInstructions` merge can be asserted without a
     * provider round-trip.
     */
    readonly compact?: typeof defaultCompact;
    /** Tracks `pinOnce` instances already preserved by an earlier compaction. */
    readonly pinOnceConsumer?: PinOnceConsumer;
    /**
     * True when a skill was freshly invoked since the last compaction, allowing
     * a re-activated skill to be pinned verbatim for a new cycle.
     */
    readonly isSkillFreshlyInvoked?: (name: string) => boolean;
    /**
     * Skill names retiring on this compaction from `skillReinjector` (whose
     * bodies are context-hook injections rather than persisted entries), so the
     * summary still emits the 1-line reload index.
     */
    readonly getRetiringSkills?: () => readonly string[];
    /**
     * Default focus instructions prepended before any caller-supplied
     * `customInstructions` and the pin directive (e.g. bot group rules).
     */
    readonly defaultCompactionInstructions?: string;
}

export type PinAwareCompactHookResult =
    { compaction: CompactResult } | { decline: true } | undefined;

type CompactionReason = "manual" | "threshold" | "overflow";

/**
 * Re-cut an empty preparation when pi already detected threshold or overflow
 * pressure, so fixed window-proportional `keepRecentTokens` cannot deadlock
 * compaction when provider `usage` outpaces `chars/4` estimation.
 */
function recutEmptyPreparation(
    preparation: CompactionPreparation,
    reason: CompactionReason | undefined,
): { preparation: CompactionPreparation; keepRecentTokens: number } | undefined {
    if (reason !== "overflow" && reason !== "threshold") return undefined;
    if (preparation.retainedTail.length === 0) return undefined;

    const estimator = preparation.settings.tokenEstimator ?? "cjk-aware";
    const compactableTokens = preparation.retainedTail.reduce(
        (sum, message) => sum + estimateTokens(message, estimator),
        0,
    );
    if (
        reason === "threshold" &&
        (preparation.retainedTail.length < MIN_ADAPTIVE_AUTO_MESSAGES ||
            compactableTokens < MIN_ADAPTIVE_AUTO_TOKENS)
    ) {
        return undefined;
    }

    const syntheticEntries: Entry[] = preparation.retainedTail.map((message, index) => ({
        type: "message",
        id: `recut:${index}`,
        parentId: index === 0 ? null : `recut:${index - 1}`,
        seq: index + 1,
        timestamp:
            typeof (message as { timestamp?: unknown }).timestamp === "number"
                ? (message as { timestamp: number }).timestamp
                : index + 1,
        message,
    }));

    const adaptiveKeep = manualKeepRecentTokens(compactableTokens);
    const rawCandidates = reason === "overflow" ? [adaptiveKeep, 1, 0] : [adaptiveKeep];
    const seen = new Set<number>();
    const candidates: number[] = [];
    for (const keep of rawCandidates) {
        if (keep < preparation.settings.keepRecentTokens && !seen.has(keep)) {
            seen.add(keep);
            candidates.push(keep);
        }
    }

    for (const keepRecentTokens of candidates) {
        const res = prepareCompaction(syntheticEntries, {
            ...preparation.settings,
            keepRecentTokens,
        });
        if (!res.ok || res.value === undefined) continue;
        if (
            res.value.messagesToSummarize.length === 0 &&
            res.value.turnPrefixMessages.length === 0
        ) {
            continue;
        }
        const mergedFileOps = {
            read: new Set([...preparation.fileOps.read, ...res.value.fileOps.read]),
            written: new Set([...preparation.fileOps.written, ...res.value.fileOps.written]),
            edited: new Set([...preparation.fileOps.edited, ...res.value.fileOps.edited]),
        };
        return {
            preparation: {
                ...res.value,
                tokensBefore: preparation.tokensBefore,
                previousSummary: preparation.previousSummary,
                fileOps: mergedFileOps,
            },
            keepRecentTokens,
        };
    }
    return undefined;
}

export function buildPinAwareCompactHook(
    opts: PinAwareCompactHookOptions,
): (event: {
    reason?: CompactionReason;
    preparation: CompactionPreparation;
    customInstructions?: string;
}) => Promise<PinAwareCompactHookResult> {
    return async (event) => {
        try {
            // pi's preparation already reflects the shared settings, so the
            // cut-point is taken as-is unless threshold/overflow pressure left
            // an empty cut that adaptive re-cutting can salvage.
            const reason = event.reason ?? "unknown";
            let preparation = event.preparation;
            const retainedTailLen = preparation.retainedTail.length;
            const retainedTailEstTokens = preparation.retainedTail.reduce(
                (sum, m) => sum + estimateTokens(m),
                0,
            );
            const retainedTailCjkTokens = preparation.retainedTail.reduce(
                (sum, m) => sum + estimateCjkAwareTokens(m),
                0,
            );
            const lastEntryRole = preparation.retainedTail.at(-1)?.role ?? "none";
            const diagFields = {
                reason,
                tokensBefore: preparation.tokensBefore,
                keepRecentTokens: preparation.settings.keepRecentTokens,
                retainedTailLen,
                retainedTailEstTokens,
                retainedTailCjkTokens,
                lastEntryRole,
            };

            if (
                preparation.messagesToSummarize.length === 0 &&
                preparation.turnPrefixMessages.length === 0
            ) {
                const recut = recutEmptyPreparation(preparation, event.reason);
                if (recut) {
                    const prevKeepRecentTokens = preparation.settings.keepRecentTokens;
                    preparation = recut.preparation;
                    log.info("before_compaction: adaptive re-cut recovered empty cut", {
                        ...diagFields,
                        prevKeepRecentTokens,
                        nextKeepRecentTokens: recut.keepRecentTokens,
                        toSummarize: preparation.messagesToSummarize.length,
                        turnPrefix: preparation.turnPrefixMessages.length,
                        retainedTailLen: preparation.retainedTail.length,
                    });
                } else {
                    if (event.reason === "overflow") {
                        log.error(
                            "declining overflow compaction: no messages to summarize",
                            diagFields,
                        );
                    } else {
                        log.warn("declining compaction: no messages to summarize", diagFields);
                    }
                    return { decline: true };
                }
            }

            log.info("before_compaction: summarizing", {
                reason,
                tokensBefore: preparation.tokensBefore,
                keepRecentTokens: preparation.settings.keepRecentTokens,
                toSummarize: preparation.messagesToSummarize.length,
                turnPrefix: preparation.turnPrefixMessages.length,
                retainedTailLen: preparation.retainedTail.length,
                lastEntryRole,
            });

            const model = await opts.getModel();
            if (model === undefined) {
                // No model on the lane — decline and let pi's default path run.
                return undefined;
            }

            // Extract pin content from both message pools; strip from text so
            // the summarizer does not paraphrase bodies that will be appended.
            const { pinned, stripped: rawStripped } = applyPinExtraction(preparation);

            // Also strip retired `<skill_body>` blocks carried inside the prior
            // compaction's summary tail so they do not leak across compactions.
            const prevCleanup = stripRetiredSkillsFromPreviousSummary(
                rawStripped.previousSummary,
                opts.isSkillFreshlyInvoked,
            );
            const stripped: CompactionPreparation =
                prevCleanup.summary === rawStripped.previousSummary
                    ? rawStripped
                    : { ...rawStripped, previousSummary: prevCleanup.summary };

            // Partition `pinOnce` segments: an already-consumed skill_body that
            // was not freshly re-invoked is retired to a 1-line index instead of
            // being pinned verbatim forever.
            const activePinned: PinnedSegment[] = [];
            const activeSkillNames = new Set<string>();
            const retiredSkills: string[] = [];
            const addRetiredSkill = (name: string | undefined): void => {
                if (name && !activeSkillNames.has(name) && !retiredSkills.includes(name)) {
                    retiredSkills.push(name);
                }
            };
            for (const segment of pinned) {
                const isPinOnce =
                    (tagRegistry[segment.name]?.compression as { kind: string } | undefined)
                        ?.kind === "pinOnce";
                const skillName = segment.name === "skill_body" ? segment.attrs.name : undefined;
                const alreadyConsumed =
                    isPinOnce &&
                    (opts.pinOnceConsumer?.isConsumed(segment.instanceId) ?? false) &&
                    !(
                        skillName !== undefined &&
                        (opts.isSkillFreshlyInvoked?.(skillName) ?? false)
                    );
                if (alreadyConsumed) {
                    addRetiredSkill(skillName);
                    continue;
                }
                activePinned.push(segment);
                if (skillName) activeSkillNames.add(skillName);
            }
            for (const name of prevCleanup.retiredNames) {
                addRetiredSkill(name);
            }
            for (const name of opts.getRetiringSkills?.() ?? []) {
                addRetiredSkill(name);
            }

            // Pin handling rides on `customInstructions` (`Additional focus:`),
            // not a conversation preface — the latter is serialized as session
            // content. Auto-compact and manual RPC share this path.
            const customInstructions = mergeCompactionInstructions(
                event.customInstructions,
                activePinned.map((p) => String(p.name)),
                opts.defaultCompactionInstructions,
            );

            // A retry-policy read failure is tolerated rather than fatal:
            // losing resilience is better than losing pin handling.
            const retry: RetryPolicy | undefined = await opts
                .getRetryPolicy()
                .catch(() => undefined);
            const compactRes = opts.compact
                ? await opts.compact(
                      stripped,
                      opts.models,
                      model,
                      customInstructions,
                      undefined,
                      retry,
                      undefined,
                      harnessContext,
                  )
                : await summarizeCompaction(
                      stripped,
                      opts.models,
                      model,
                      customInstructions,
                      retry,
                      harnessContext,
                  );
            if (!compactRes.ok) {
                if (compactRes.error.message === NO_MESSAGES_TO_SUMMARIZE) {
                    if (event.reason === "overflow") {
                        log.error(
                            "declining overflow compaction after pin extraction: no messages to summarize",
                            diagFields,
                        );
                    } else {
                        log.warn(
                            "declining compaction after pin extraction: no messages to summarize",
                            diagFields,
                        );
                    }
                    return { decline: true };
                }
                log.error("compaction summarizer failed:", compactRes.error);
                return undefined; // fall back to harness default
            }
            const base = compactRes.value;

            const textMessages = collectTextMessages(preparation);
            const extended = extractExtendedFileOps(textMessages);
            const tail = buildPinnedTail(activePinned) + buildRetiredSkillsNote(retiredSkills);

            const consumedPinOnceInstances = activePinned
                .filter(
                    (p) =>
                        (tagRegistry[p.name]?.compression as { kind: string } | undefined)?.kind ===
                        "pinOnce",
                )
                .map((p) => p.instanceId);

            const details: PinAwareCompactionDetails = {
                readFiles: uniqueMerge(
                    detailList(base.details, "readFiles"),
                    extended.extraReadFiles,
                ),
                modifiedFiles: uniqueMerge(
                    detailList(base.details, "modifiedFiles"),
                    extended.extraModifiedFiles,
                ),
                consumedPinOnceInstances,
            };

            const compaction: CompactResult = {
                summary: base.summary + tail,
                tokensBefore: base.tokensBefore,
                // `details` is structurally JSON but declared with readonly
                // arrays, which `JsonValue` does not accept. pi only persists
                // it, so the cast is safe.
                details: details as unknown as JsonValue,
                // Carry pi's retained tail through unchanged. These are the
                // recent messages kept verbatim after the cut point; dropping
                // them would silently delete the tail of the conversation.
                retainedTail: base.retainedTail,
                ...(base.usage === undefined ? {} : { usage: base.usage }),
            };
            return { compaction };
        } catch (err) {
            log.error("hook threw, falling back:", err);
            return undefined;
        }
    };
}
