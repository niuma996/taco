/** CompactionController — auto-compaction scheduling + manual compaction entry point. */

import { performance } from "node:perf_hooks";
import type { CompactionFailureReason, SessionCompactResult } from "@taco-ai/protocol";
import { DEFAULT_COMPACTION_ENABLED, DEFAULT_COMPACTION_THRESHOLD } from "@taco-ai/protocol";
import {
    type ResolvedCompaction,
    readGlobalConfig,
    validateCompactionConfig,
} from "../../config/config.ts";
import { waitForEvent } from "../../lib/async.ts";
import { contextFor, harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import { isBusyError, toHarnessError } from "../harness/harnessErrors.ts";
import type { AgentLane, Entry, ExecutionToolContext } from "../pi/types.ts";
import type { AgentHarness } from "../pi/values.ts";
import { CompactionError, LaneBusy, NothingToCompact, prepareCompaction } from "../pi/values.ts";
import {
    deriveCompactionSettings,
    estimateCompactableTokens,
    MIN_ADAPTIVE_AUTO_MESSAGES,
    MIN_ADAPTIVE_AUTO_TOKENS,
    manualKeepRecentTokens,
    triggerTokens,
} from "./compactionSettings.ts";
import type { ContextUsage } from "./contextInfoService.ts";
import type { PinOnceConsumer } from "./pinOnceConsumer.ts";

const log = createLogger("compactionController");

/**
 * Reads the resolved global compaction config from disk / CLI.
 * Injection point: tests can swap in a spy to count readFileSync calls;
 * production code uses the default `readGlobalConfig`.
 */
export type ReadGlobalConfig = () => ReturnType<typeof readGlobalConfig>;

/**
 * Monotonic clock source. `performance.now()` is immune to system-time
 * backwards jumps (NTP slew, manual clock change, leap second); `Date.now()`
 * would risk "cache never expires after the clock is moved backward".
 * Injection point: tests can swap a fake clock; production code uses
 * `performance.now()`.
 */
export type Now = () => number;

/**
 * Compaction lifecycle signal. Emitted as a strictly paired start/end around
 * manual/post-run compactions (`runCompact`) and run-internal threshold or
 * overflow compactions (`subscribe`), so downstream consumers (the push
 * adapter's in-flight map, the desktop input freeze) cannot stay latched on.
 *
 * `runCompact` owns admission refusals (`LaneBusy` / `NothingToCompact`) where
 * pi emits nothing. `subscribe` handles run-internal `compaction_start` /
 * `compaction_end` synchronously on start and closes any open pair on `fault`
 * or disposer teardown. Success is reported through `committed`, not through a
 * `session_compact` event (pi 0.85 has no such event).
 */
export type CompactionLifecycleSignal =
    | { phase: "start"; tokensBefore: number }
    | {
          phase: "end";
          /**
           * Set when compaction failed without a committed summary and was not
           * marked `silent`. An unset `reason` with an unset `committed` and
           * `silent` means the classification pipeline itself did not run.
           */
          reason?: CompactionFailureReason;
          /** Present only when a compaction entry was committed. */
          committed?: { summaryChars: number; fromHook: boolean; tokensBefore?: number };
          /** Non-fatal end without a committed entry (e.g. run-internal declined/aborted or dispose). */
          silent?: boolean;
      };

/** Map a non-completed pi compaction operation status to a wire failure reason. */
function classifyCompactionStatus(
    status: "declined" | "aborted" | "failed",
): CompactionFailureReason {
    return status === "declined" ? "cancelled" : status === "aborted" ? "aborted" : "harness_error";
}

/**
 * Map a compaction failure onto the wire-visible failure reason.
 *
 * pi 0.85 splits failures across two error families, and each is read through
 * its own structured discriminant rather than its message:
 *
 *   - Tagged errors (`LaneBusy`, `NothingToCompact`) carry `_tag`.
 *     `toHarnessError` copies `_tag` onto its wrapper but not the prototype,
 *     so the tag is checked as a string as well as via the `.is()` guard.
 *   - `CompactionError` carries a structured `code` and no `_tag`.
 *
 * A `before_compaction` hook returning `{decline: true}` is not an error in
 * 0.85 — `compact()` succeeds with `declined` status, handled at the call site.
 * The `cancelled` reason survives here for pre-0.85 sessions and test doubles
 * that still surface a cancelling hook as a rejection.
 */
function classifyCompactFailure(e: unknown): CompactionFailureReason {
    if (isBusyError(e)) return "busy";
    if (NothingToCompact.is(e)) return "nothing";
    const tag = (e as { _tag?: unknown } | null)?._tag;
    if (tag === "NothingToCompact") return "nothing";
    // Read `code` before falling back to the message so a reworded pi message
    // cannot silently reclassify a cancellation as a harness failure. The name
    // check covers a duplicate pi copy for which `instanceof` would be false.
    if (
        e instanceof CompactionError ||
        (e as { name?: unknown } | null)?.name === "CompactionError"
    ) {
        return (e as { code?: unknown }).code === "aborted" ? "aborted" : "harness_error";
    }
    // Message sniffing stays as the backstop for test doubles and non-pi
    // rejections (e.g. a raw AbortError from a wrapper), which carry no code.
    const message = e instanceof Error ? e.message : String(e);
    if (/nothing to compact/i.test(message)) return "nothing";
    if (/abort/i.test(message)) return "aborted";
    if (/cancel/i.test(message)) return "cancelled";
    return "harness_error";
}

/**
 * Internal `session.event` type names carrying the lifecycle signal from
 * AttachedSession to CompactionPushAdapter. Sidecar-internal — the adapter
 * consumes them and never forwards the raw event, so they stay off the wire.
 * Prefixed to avoid colliding with any pi event type.
 */
export const COMPACTION_START_EVENT = "taco_compaction_start";
export const COMPACTION_END_EVENT = "taco_compaction_end";

export type CompactionLifecycleEvent =
    | { type: typeof COMPACTION_START_EVENT; tokensBefore?: number }
    | {
          type: typeof COMPACTION_END_EVENT;
          reason?: CompactionFailureReason;
          committed?: { summaryChars: number; fromHook: boolean; tokensBefore?: number };
          silent?: boolean;
      };

export interface CompactionControllerOptions {
    /** Owns the event bus the controller subscribes to. */
    harness: AgentHarness<ExecutionToolContext>;
    /** Owns `compact()` and the idle signal. */
    lane: AgentLane;
    /** Injected compaction policy (undefined falls back to enabled=true/threshold=0.7). */
    compaction?: ResolvedCompaction;
    /** Shared context-usage read path — supplied by ContextInfoService to avoid duplicated buildContext. */
    getContextUsage: () => Promise<ContextUsage>;
    /** PinOnceConsumer — updates its consumed set when a compaction completes. */
    pinOnceConsumer?: PinOnceConsumer;
    /** Get current session's branch entries — used to update PinOnceConsumer. */
    getSessionEntries: () => Promise<Entry[]>;
    /**
     * Read one entry by id. Used to recover the committed compaction entry's
     * `tokensBefore` / `fromHook`, which pi 0.85's `compaction_end` event no
     * longer carries inline.
     */
    getEntry: (id: string) => Promise<Entry | undefined>;
    /**
     * Injected global-config reader — primarily for tests; production uses the default
     * `readGlobalConfig`. Lets `effectiveCompaction()` be tested without mocking `node:fs`.
     */
    readGlobalConfig?: ReadGlobalConfig;
    /**
     * TTL (ms) for `effectiveCompaction()`. Production passes nothing and uses
     * `EFFECTIVE_TTL_MS`. Tests can pass a small value (e.g. 50) to avoid real
     * wall-clock waits — same injection pattern as `readGlobalConfig`.
     */
    effectiveTtlMs?: number;
    /**
     * Injected clock source — tests can swap a fake clock; production uses
     * `performance.now()`. Monotonic to avoid system-time jumps invalidating
     * the cache-expiry check.
     */
    now?: Now;
    /**
     * Paired compaction lifecycle sink. Supplied by AttachedSession, which
     * forwards each signal onto the `session.event` stream. Absent in tests
     * that do not exercise the push path.
     */
    onLifecycle?: (signal: CompactionLifecycleSignal) => void;
}

/**
 * TTL cache duration (ms) for `effectiveCompaction()`. Each call reads
 * `~/.taco/taco.json` from disk, and the function is hot — invoked by
 * `maybeCompact()` on every `run_end` and by `getCompactionThreshold` on every
 * context build / `session_before_compact`. 1s covers 99% of "user changed
 * the threshold and immediately starts the next turn" scenarios; explicit
 * `invalidate()` (triggered by `settings.write`) makes user edits visible
 * nanoseconds after the write.
 */
const EFFECTIVE_TTL_MS = 1_000;

type CompactRequest =
    | {
          kind: "manual";
          customInstructions?: string;
          signal?: AbortSignal;
      }
    | { kind: "auto"; signal: AbortSignal; keepRecentTokensOverride?: number };

function countToSummarize(
    prep:
        | { messagesToSummarize: readonly unknown[]; turnPrefixMessages: readonly unknown[] }
        | undefined,
): number {
    return (prep?.messagesToSummarize.length ?? 0) + (prep?.turnPrefixMessages.length ?? 0);
}

export class CompactionController {
    private readonly harness: AgentHarness<ExecutionToolContext>;
    private readonly lane: AgentLane;
    private readonly compaction: ResolvedCompaction | undefined;
    private readonly getContextUsage: () => Promise<ContextUsage>;
    private readonly pinOnceConsumer?: PinOnceConsumer;
    private readonly getSessionEntries: () => Promise<Entry[]>;
    private readonly getEntry: (id: string) => Promise<Entry | undefined>;
    private readonly readGlobalConfig: ReadGlobalConfig;
    private readonly effectiveTtlMs: number;
    private readonly now: Now;
    private readonly onLifecycle?: (signal: CompactionLifecycleSignal) => void;
    /**
     * Serialized auto-compaction-check promise. Each `run_end` event chains onto
     * the current run; does not block the caller, and an error in one run never
     * propagates to the UI.
     */
    private compactionCheck: Promise<void> = Promise.resolve();
    /** Controllers for post-run checks that are queued or running. */
    private readonly autoCompactionAborts = new Set<AbortController>();
    /** Serializes async run-internal `compaction_end` entry reads ahead of subsequent `runCompact` starts. */
    private runCompactionLifecycle: Promise<void> = Promise.resolve();
    /** Guards run-internal end emissions and blocks `runCompact` from clobbering an active run-internal slot. */
    private runCompactionStarted = false;
    /** True after run-internal `compaction_end(completed)` while `readCompactionEntry` is still in flight. */
    private runCompactionPendingEnd = false;
    /** Monotonic token invalidating stale async run-internal `end` reads after fault/dispose closes the pair. */
    private runCompactionSeq = 0;
    /** Single-flight lock so concurrent `runCompact` calls never overlap before lane admission. */
    private runCompactInFlight = false;
    /** Latest token count reported by `turn_end` on this lane, used for synchronous run-internal `start` pushes. */
    private lastObservedTokens = 0;
    /**
     * Short-TTL cache for `effectiveCompaction()`. `undefined` means not cached
     * or invalidated. The `settings.write` handler invalidates after writing,
     * so steady state has zero disk reads and user changes take effect on
     * the very next call.
     */
    private cachedEffective: { value: ResolvedCompaction; expiresAt: number } | undefined;

    constructor(opts: CompactionControllerOptions) {
        this.harness = opts.harness;
        this.lane = opts.lane;
        this.compaction = opts.compaction;
        this.getContextUsage = opts.getContextUsage;
        this.pinOnceConsumer = opts.pinOnceConsumer;
        this.getSessionEntries = opts.getSessionEntries;
        this.getEntry = opts.getEntry;
        this.readGlobalConfig = opts.readGlobalConfig ?? readGlobalConfig;
        this.effectiveTtlMs = opts.effectiveTtlMs ?? EFFECTIVE_TTL_MS;
        this.now = opts.now ?? (() => performance.now());
        this.onLifecycle = opts.onLifecycle;
    }

    /**
     * Run `harness.compact()` bracketed by a paired lifecycle start/end.
     * `finally` is the pairing guarantee — every path out of `compact()` (hook
     * cancel, summary failure, `session_compact` never emitted, busy) still
     * emits `end`, so a consumer's in-flight state cannot latch. Guards around
     * each emit keep a lifecycle-sink throw from becoming a compaction failure.
     * Returns the classified outcome rather than throwing, so the RPC reports
     * the same classification the sink published.
     *
     * Manual compaction publishes `start` immediately — the user is waiting.
     * Auto-compaction publishes it only once pi admits the operation, so losing
     * the admission race to a new prompt (LaneBusy) or to Stop stays invisible
     * instead of toasting a failure nobody asked for. `end` is emitted iff
     * `start` was.
     *
     * `signal` cancels before lane admission. Manual compact temporarily
     * replaces `keepRecentTokens` (sized from compactable entries) for this
     * call only; auto compact leaves the shared threshold-derived settings
     * alone. An empty cut (no history, no split-turn prefix) is `nothing`.
     */
    private async runCompact(
        request: CompactRequest,
    ): Promise<{ ok: true } | { ok: false; reason: CompactionFailureReason; error: unknown }> {
        const { signal } = request;
        const busyResult = () => ({
            ok: false as const,
            reason: "busy" as const,
            error: new LaneBusy({
                lane: this.lane.name,
                operationId: "run-compaction",
                operationKind: "compaction",
                message: "run-internal compaction already in progress",
            }),
        });
        if (this.runCompactInFlight || this.runCompactionStarted) return busyResult();
        this.runCompactInFlight = true;
        let started = false;
        let reason: CompactionFailureReason | undefined;
        let committed:
            | { summaryChars: number; fromHook: boolean; tokensBefore?: number }
            | undefined;
        let error: unknown;
        let previousKeep: number | undefined;
        let disposeStartListener: (() => void) | undefined;
        try {
            let tokensBefore = 0;
            let tokensRead = false;
            while (true) {
                if (this.runCompactionStarted) return busyResult();
                const pending = this.runCompactionLifecycle;
                await pending;
                if (this.runCompactionStarted) return busyResult();
                if (!tokensRead) {
                    tokensBefore = await this.readTokensBefore();
                    tokensRead = true;
                    continue;
                }
                if (this.runCompactionLifecycle === pending) break;
            }
            const emitStart = (): void => {
                if (started) return;
                started = true;
                this.emitLifecycle({ phase: "start", tokensBefore });
            };
            if (request.kind === "manual") {
                emitStart();
            } else {
                // lane.compact() always admits with reason "manual"; run-internal
                // threshold/overflow compactions carry their own reason.
                disposeStartListener = this.harness.events.on("compaction_start", (event) => {
                    if (event.lane === this.lane.name && event.reason === "manual") emitStart();
                });
            }
            if (request.kind === "manual") {
                const current = await this.harness.getCompactionSettings(harnessContext);
                const entries = await this.getSessionEntries();
                // Size manual retention from the compactable messages' own
                // chars/4 estimate (the same scale `findCutPoint` accumulates),
                // not provider `usage.totalTokens` which includes system prompt,
                // tool schemas, and gateway-specific cache accounting.
                let keepRecentTokens = manualKeepRecentTokens(estimateCompactableTokens(entries));
                let prepared = prepareCompaction(entries, {
                    enabled: true,
                    reserveTokens: current.reserveTokens,
                    keepRecentTokens,
                });
                if (!prepared.ok) throw toHarnessError("compact", prepared.error);
                // User-initiated compact fallback: if the conversation has
                // compactable entries but the 30% retention budget still pulls
                // the cut back to index 0 (e.g. a single turn with a short
                // assistant reply), tighten the budget so we still cut a prefix.
                // `0` is tried after `1` only for a trailing message whose
                // `estimateTokens` is 0 (e.g. empty text / redacted thinking);
                // pi accepts `keepRecentTokens >= 0` and `finally` restores it.
                if (prepared.value !== undefined && countToSummarize(prepared.value) === 0) {
                    for (const fallbackKeep of [1, 0]) {
                        if (fallbackKeep >= keepRecentTokens) continue;
                        const tightened = prepareCompaction(entries, {
                            enabled: true,
                            reserveTokens: current.reserveTokens,
                            keepRecentTokens: fallbackKeep,
                        });
                        if (!tightened.ok) throw toHarnessError("compact", tightened.error);
                        if (countToSummarize(tightened.value) > 0) {
                            keepRecentTokens = fallbackKeep;
                            prepared = tightened;
                            break;
                        }
                    }
                }
                // A split turn parks the prefix in `turnPrefixMessages` and
                // leaves `messagesToSummarize` empty — that is still a cut
                // (single-turn sessions). Only refuse when both pools are empty.
                if (prepared.value === undefined || countToSummarize(prepared.value) === 0) {
                    throw new NothingToCompact({
                        lane: "main",
                        message: "manual compact would retain the whole conversation",
                    });
                }
                previousKeep = current.keepRecentTokens;
                if (current.keepRecentTokens !== keepRecentTokens) {
                    await this.harness.setCompactionSettings(
                        { ...current, keepRecentTokens },
                        harnessContext,
                    );
                }
            } else if (request.keepRecentTokensOverride !== undefined) {
                const current = await this.harness.getCompactionSettings(harnessContext);
                if (current.keepRecentTokens !== request.keepRecentTokensOverride) {
                    previousKeep = current.keepRecentTokens;
                    await this.harness.setCompactionSettings(
                        { ...current, keepRecentTokens: request.keepRecentTokensOverride },
                        harnessContext,
                    );
                }
            }
            if (signal?.aborted) {
                reason = "aborted";
                return { ok: false, reason, error: signal.reason };
            }
            const result =
                request.kind === "manual"
                    ? await this.lane.compact(
                          request.customInstructions === undefined
                              ? undefined
                              : { customInstructions: request.customInstructions },
                          signal ? contextFor(signal) : harnessContext,
                      )
                    : await this.lane.compact(undefined, harnessContext);
            if (!result.ok) throw toHarnessError("compact", result.error);
            // Admitted — keep the pair intact even if the start event was missed.
            if (!started) {
                started = true;
                this.emitLifecycle({ phase: "start", tokensBefore });
            }
            const record = result.value.compaction;
            if (record.status === "completed") {
                // The record's `tipId` is the committed compaction entry (pi sets
                // it from the operation's resultEntryId on success). Read it here
                // because the end signal is the only channel carrying the toast
                // figures — pi 0.85 has no `session_compact` event to read them from.
                const entry = await this.readCompactionEntry(record.tipId);
                if (entry === undefined) {
                    // Completed but unverifiable (null tipId, disk miss, GC).
                    // Must not return ok: the toast already treats a missing
                    // committed summary as failure, and the RPC has to match.
                    reason = "harness_error";
                } else {
                    this.lastObservedTokens = 0;
                    committed = {
                        summaryChars: entry.summaryChars,
                        fromHook: entry.fromHook,
                        tokensBefore: entry.tokensBefore,
                    };
                }
            } else {
                // `declined` means a `before_compaction` hook refused; `aborted`
                // and `failed` speak for themselves. None of them throw in 0.85,
                // so the reason has to be derived from the operation record.
                reason = classifyCompactionStatus(record.status);
            }
        } catch (e) {
            reason = classifyCompactFailure(e);
            error = e;
        } finally {
            disposeStartListener?.();
            if (previousKeep !== undefined) {
                try {
                    const current = await this.harness.getCompactionSettings(harnessContext);
                    if (current.keepRecentTokens !== previousKeep) {
                        await this.harness.setCompactionSettings(
                            { ...current, keepRecentTokens: previousKeep },
                            harnessContext,
                        );
                    }
                } catch (e) {
                    log.error("compaction failed to restore keepRecentTokens:", e);
                }
            }
            if (started) {
                this.emitLifecycle({
                    phase: "end",
                    ...(reason ? { reason } : {}),
                    ...(committed ? { committed } : {}),
                });
            }
            this.runCompactInFlight = false;
        }
        return reason === undefined ? { ok: true } : { ok: false, reason, error };
    }

    /** Safely forward a lifecycle signal to the sink without throwing into callers. */
    private emitLifecycle(signal: CompactionLifecycleSignal): void {
        try {
            this.onLifecycle?.(signal);
        } catch (e) {
            log.error(`compaction lifecycle ${signal.phase} sink threw:`, e);
        }
    }

    /** True when a compaction event originates from a run (`threshold`/`overflow`), not `lane.compact()`. */
    private isRunInternalCompaction(event: { lane?: string; reason?: string }): boolean {
        return event.lane === this.lane.name && event.reason !== "manual";
    }

    /** Synchronously close an open run-internal compaction pair, if any (including in-flight entry reads). */
    private closeOpenRunCompaction(opts: {
        reason?: CompactionFailureReason;
        silent?: boolean;
    }): void {
        if (!this.runCompactionStarted && !this.runCompactionPendingEnd) return;
        this.runCompactionSeq++;
        this.runCompactionStarted = false;
        this.runCompactionPendingEnd = false;
        this.emitLifecycle({
            phase: "end",
            ...(opts.reason ? { reason: opts.reason } : {}),
            ...(opts.silent ? { silent: true } : {}),
        });
    }

    /** Enqueue a run-internal lifecycle transition on the serialized chain. */
    private enqueueRunCompactionLifecycle(step: () => Promise<void>): void {
        const next = this.runCompactionLifecycle.then(step);
        this.runCompactionLifecycle = next.catch((e) => {
            log.error("run-internal compaction lifecycle failed:", e);
        });
    }

    /**
     * Best-effort pre-compaction token estimate for the `start` signal.
     * Never throws — the interlock matters, the number is cosmetic.
     */
    private async readTokensBefore(): Promise<number> {
        try {
            return (await this.getContextUsage()).usedTokens;
        } catch {
            return 0;
        }
    }

    /**
     * Returns the currently effective compaction settings.
     * Precedence: on-disk `taco.json` > injected (CLI override) > built-in default.
     * TTL cache: repeated calls within `effectiveTtlMs` (default 1s) hit cache.
     * The `settings.write` handler calls `invalidate()` after writing.
     */
    effectiveCompaction(): ResolvedCompaction {
        const now = this.now();
        if (this.cachedEffective && this.cachedEffective.expiresAt > now) {
            return this.cachedEffective.value;
        }
        const injected = this.compaction;
        let onDisk: ResolvedCompaction | undefined;
        try {
            onDisk = validateCompactionConfig(this.readGlobalConfig().compaction, "taco.json");
        } catch (e) {
            // On-disk value is broken — log it, fall back to injected / default, do not block the decision.
            log.error("effectiveCompaction: bad on-disk config:", e);
        }
        const value: ResolvedCompaction = {
            enabled: onDisk?.enabled ?? injected?.enabled ?? DEFAULT_COMPACTION_ENABLED,
            threshold: onDisk?.threshold ?? injected?.threshold ?? DEFAULT_COMPACTION_THRESHOLD,
        };
        // Freeze before caching: cache hits return the reference (zero copy), callers can't mutate it.
        Object.freeze(value);
        this.cachedEffective = { value, expiresAt: now + this.effectiveTtlMs };
        return value;
    }

    /**
     * Explicitly invalidate the TTL cache for `effectiveCompaction()`.
     *
     * Called by the `settings.write` handler after writing the compaction
     * field, so a user threshold change in Settings is reflected by the very
     * next `effectiveCompaction()` call (no waiting for TTL). The derived
     * settings are re-pushed as a side effect — without that, pi's own
     * turn-boundary check would keep firing on the previous threshold.
     *
     * Fire-and-forget: the settings fanout that calls this is synchronous, and
     * `maybeCompact` reads the fresh threshold through `effectiveCompaction()`
     * regardless of whether the push has landed yet.
     */
    invalidate(): void {
        this.cachedEffective = undefined;
        void this.syncSettings();
    }

    /**
     * Push the derived settings onto pi, so all three compaction paths (pi's
     * turn-boundary overflow check, `maybeCompact`, and the pin-aware hook)
     * read one instance instead of three disagreeing ones.
     *
     * Re-derived on every call rather than cached: the inputs are a config
     * field and the lane's model window, both of which change without this
     * controller being reconstructed (pi 0.85 keeps model selection per-lane).
     *
     * Guarded by comparison — `setCompactionSettings` emits a `config_update`
     * event, so an unconditional write would broadcast on every attach and
     * every settings write whether or not anything actually moved.
     */
    async syncSettings(): Promise<void> {
        const { enabled, threshold } = this.effectiveCompaction();
        let contextWindow = 0;
        try {
            contextWindow = (await this.lane.getModel(harnessContext))?.contextWindow ?? 0;
        } catch (e) {
            log.error("syncSettings: could not read the model window:", e);
            return;
        }
        const next = deriveCompactionSettings(enabled, threshold, contextWindow);
        try {
            const current = await this.harness.getCompactionSettings(harnessContext);
            if (
                current.enabled === next.enabled &&
                current.reserveTokens === next.reserveTokens &&
                current.keepRecentTokens === next.keepRecentTokens
            ) {
                return;
            }
            await this.harness.setCompactionSettings(next, harnessContext);
        } catch (e) {
            log.error("syncSettings: could not apply compaction settings:", e);
        }
    }

    /**
     * Subscribe to the harness events this controller reacts to. Returns one
     * disposer per subscription for the caller to release on detach.
     *
     * Two triggers:
     *  - `run_end` → schedule an auto-compaction check (deferred via
     *    `lane.waitForIdle` so it does not race a queued steer / follow-up
     *    turn, nor a compaction or navigation operation)
     *  - `compaction_end` → maintain the pinOnce consumed set for pinOnce
     *    tenants (such as `skill_body`; see `wireHooks.pinOnceConsumer`)
     */
    subscribe(): Array<() => void> {
        const disposers: Array<() => void> = [];

        disposers.push(
            this.harness.events.on("run_end", () => {
                this.scheduleCompactionCheck();
            }),
        );

        disposers.push(
            this.harness.events.on("turn_end", (event) => {
                if (event.lane !== this.lane.name) return;
                const usage = (
                    event.message as {
                        usage?: {
                            totalTokens?: number;
                            input?: number;
                            output?: number;
                            cacheRead?: number;
                            cacheWrite?: number;
                        };
                    }
                )?.usage;
                if (!usage) return;
                const total =
                    usage.totalTokens ||
                    (usage.input ?? 0) +
                        (usage.output ?? 0) +
                        (usage.cacheRead ?? 0) +
                        (usage.cacheWrite ?? 0);
                if (total > 0) this.lastObservedTokens = total;
            }),
        );

        disposers.push(
            this.harness.events.on("compaction_start", (event) => {
                log.info("compaction_start", {
                    lane: event.lane,
                    runId: event.runId,
                    reason: event.reason,
                });
                // Manual and post-run auto compactions go through `runCompact()`,
                // which already emits its own paired lifecycle signals.
                if (this.isRunInternalCompaction(event)) {
                    if (this.runCompactionStarted || this.runCompactionPendingEnd) {
                        this.closeOpenRunCompaction({ silent: true });
                    }
                    this.runCompactionSeq++;
                    this.runCompactionStarted = true;
                    this.runCompactionPendingEnd = false;
                    this.emitLifecycle({
                        phase: "start",
                        tokensBefore: this.lastObservedTokens,
                    });
                }
            }),
        );

        disposers.push(
            this.harness.events.on("compaction_end", (event) => {
                const fields = {
                    lane: event.lane,
                    runId: event.runId,
                    reason: event.reason,
                    status: event.status,
                    ...(event.status === "failed" && event.error
                        ? { errorCode: event.error.code, errorMessage: event.error.message }
                        : {}),
                };
                if (event.status === "completed") {
                    log.info("compaction_end", fields);
                } else {
                    log.warn("compaction_end", fields);
                }
                if (this.isRunInternalCompaction(event) && this.runCompactionStarted) {
                    if (event.status === "completed") {
                        const seq = this.runCompactionSeq;
                        this.runCompactionStarted = false;
                        this.runCompactionPendingEnd = true;
                        this.enqueueRunCompactionLifecycle(async () => {
                            const entry = await this.readCompactionEntry(event.entryId);
                            if (seq !== this.runCompactionSeq) return;
                            this.runCompactionPendingEnd = false;
                            if (entry !== undefined) {
                                this.lastObservedTokens = 0;
                                this.emitLifecycle({
                                    phase: "end",
                                    committed: {
                                        summaryChars: entry.summaryChars,
                                        fromHook: entry.fromHook,
                                        tokensBefore: entry.tokensBefore,
                                    },
                                });
                            } else {
                                this.emitLifecycle({ phase: "end", reason: "harness_error" });
                            }
                        });
                    } else if (event.status === "declined" || event.status === "aborted") {
                        // Hook decline or Stop during a background run-internal compaction
                        // is normal control flow — close the pair without a failure toast.
                        this.closeOpenRunCompaction({ silent: true });
                    } else {
                        this.closeOpenRunCompaction({
                            reason: classifyCompactionStatus(event.status),
                        });
                    }
                }
                // Maintain the consumed set for pinOnce tenants (e.g. `skill_body`)
                // so subsequent compactions retire them to a 1-line index unless
                // freshly re-invoked.
                if (!this.pinOnceConsumer) return;
                const consumer = this.pinOnceConsumer;
                this.getSessionEntries()
                    .then((entries) => {
                        consumer.mergeConsumed(entries);
                    })
                    .catch(() => undefined);
            }),
        );

        disposers.push(
            this.harness.events.on("fault", () => {
                this.closeOpenRunCompaction({ reason: "harness_error" });
            }),
        );

        disposers.push(() => {
            this.closeOpenRunCompaction({ silent: true });
        });

        return disposers;
    }

    /**
     * Cancel a pending or active post-run automatic compaction. The lane abort
     * remains the authority for an already-admitted operation; this signal
     * covers the wait-for-idle and threshold-check window before admission.
     * Idempotent so session.abort can call it on every Stop click.
     */
    cancelAutoCompaction(): void {
        for (const controller of this.autoCompactionAborts) controller.abort();
    }

    /**
     * Serialized auto-compaction check. Multiple `run_end` events queue in
     * order; one failed compaction does not interrupt later checks.
     * Internal fire-and-forget — does not block `prompt()`.
     *
     * The check waits for lane idleness without holding the idle owner. It then
     * asks lane.compact() to atomically admit a compaction; a concurrent new
     * operation may win and produce a normal LaneBusy result.
     */
    private scheduleCompactionCheck(): void {
        const abortController = new AbortController();
        // Register synchronously with the run_end event: Stop may arrive before
        // the serialized promise chain gets its next microtask.
        this.autoCompactionAborts.add(abortController);
        const next = this.compactionCheck.then(async () => {
            try {
                if (abortController.signal.aborted) return;
                // waitForIdle observes idleness without claiming the lane's
                // idleOwner. Calling lane.compact() after this promise returns
                // therefore re-enters lane.command() safely; a new operation
                // may win the race and be reported as LaneBusy.
                await this.lane.waitForIdle(contextFor(abortController.signal));
                if (abortController.signal.aborted) return;
                await this.maybeCompact(abortController.signal);
            } catch (e: unknown) {
                if (abortController.signal.aborted) {
                    log.debug("automatic compaction cancelled:", e);
                } else {
                    // A closed lane (session detached mid-turn) is expected here.
                    log.debug("automatic compaction check did not run:", e);
                }
            } finally {
                this.autoCompactionAborts.delete(abortController);
            }
        });
        this.compactionCheck = next.catch(() => undefined);
    }

    /**
     * Auto-compaction entry. Reads effective compaction → estimates used
     * tokens → calls `harness.compact()` once usage crosses the user's
     * threshold. Swallows failures (logs only).
     *
     * Retention (`keepRecentTokens`) is not decided here — it lives in the
     * shared settings `syncSettings()` pushes, which is what keeps this path
     * and pi's turn-boundary check cutting at the same place.
     */
    private async maybeCompact(signal: AbortSignal): Promise<void> {
        if (signal.aborted) return;
        const { enabled, threshold } = this.effectiveCompaction();
        if (!enabled) return;
        let usedTokens: number;
        let contextWindow: number;
        try {
            const usage = await this.getContextUsage();
            usedTokens = usage.usedTokens;
            contextWindow = usage.model?.contextWindow ?? 0;
            if (signal.aborted) return;
        } catch (e) {
            if (!signal.aborted) log.error("maybeCompact: failed to read context:", e);
            return;
        }
        if (!contextWindow || contextWindow <= 0) {
            log.error("maybeCompact: no usable model contextWindow");
            return;
        }

        // The user's threshold is the trigger, compared directly rather than
        // through `shouldCompact`: `reserveTokens` carries the summary output
        // budget (see compactionSettings.ts), so borrowing it to express the
        // trigger would re-couple the two budgets this module just split.
        const trigger = triggerTokens(contextWindow, threshold);
        if (usedTokens <= trigger) return;
        let keepRecentTokensOverride: number | undefined;
        try {
            const [current, entries] = await Promise.all([
                this.harness.getCompactionSettings(harnessContext),
                this.getSessionEntries(),
            ]);
            if (signal.aborted) return;
            const prepared = prepareCompaction(entries, current);
            if (!prepared.ok) {
                log.error("maybeCompact: prepareCompaction failed:", prepared.error);
                return;
            }
            if (prepared.value === undefined || countToSummarize(prepared.value) === 0) {
                const compactableTokens = estimateCompactableTokens(entries);
                const retainedTailLen = prepared.value?.retainedTail.length ?? 0;
                if (
                    prepared.value !== undefined &&
                    retainedTailLen >= MIN_ADAPTIVE_AUTO_MESSAGES &&
                    compactableTokens >= MIN_ADAPTIVE_AUTO_TOKENS
                ) {
                    const adaptiveKeep = manualKeepRecentTokens(compactableTokens);
                    if (adaptiveKeep < current.keepRecentTokens) {
                        const adaptivePrepared = prepareCompaction(entries, {
                            ...current,
                            keepRecentTokens: adaptiveKeep,
                        });
                        if (
                            adaptivePrepared.ok &&
                            adaptivePrepared.value !== undefined &&
                            countToSummarize(adaptivePrepared.value) > 0
                        ) {
                            keepRecentTokensOverride = adaptiveKeep;
                            log.info(
                                "maybeCompact: tightening keepRecentTokens for adaptive auto-compaction",
                                {
                                    usedTokens,
                                    contextWindow,
                                    triggerTokens: trigger,
                                    prevKeepRecentTokens: current.keepRecentTokens,
                                    nextKeepRecentTokens: adaptiveKeep,
                                    compactableTokens,
                                    retainedTailLen,
                                    toSummarize: countToSummarize(adaptivePrepared.value),
                                },
                            );
                        }
                    }
                }
                if (keepRecentTokensOverride === undefined) {
                    log.warn(
                        "maybeCompact: skipping empty compaction under current keepRecentTokens",
                        {
                            usedTokens,
                            contextWindow,
                            triggerTokens: trigger,
                            keepRecentTokens: current.keepRecentTokens,
                            compactableTokens,
                            retainedTailLen,
                        },
                    );
                    return;
                }
            }
        } catch (e) {
            if (!signal.aborted) log.error("maybeCompact: failed to prepare compaction:", e);
            return;
        }
        // Busy / another run_end already triggered it — log and retry on the
        // next run_end. `runCompact` reports rather than throws.
        const outcome = await this.runCompact({
            kind: "auto",
            signal,
            ...(keepRecentTokensOverride === undefined ? {} : { keepRecentTokensOverride }),
        });
        if (!outcome.ok) {
            if (outcome.reason === "busy") {
                log.debug("maybeCompact: lane became busy before compaction admission");
            } else if (outcome.reason !== "aborted") {
                log.error("maybeCompact: harness.compact() failed:", outcome.reason, outcome.error);
            }
        }
    }

    /**
     * Manually trigger compaction and await pi's `compaction_end` event. RPC
     * `session.compact` calls this directly. `tokensBefore` / `fromHook` are
     * read off the committed entry named by that event, so they are only
     * available on success.
     *
     * Bounded by `COMPACT_TIMEOUT_MS` (90s). `signal` aborting, the timeout
     * elapsing, and a classified harness rejection all resolve to
     * `{ ok: false, reason }` so callers need not parse logs. Retention is
     * sized from current usage, not the auto-compact trigger, so Compact on a
     * 1M-window session that is 10% full still cuts history; if
     * `prepareCompaction` would summarize nothing under that budget, the call
     * returns `nothing` without committing an empty summary.
     *
     * The caller's signal is threaded into pi's Context (`contextFor`), so
     * aborting cancels the in-flight summary LLM call — pi hands
     * `context.abortSignal` to the provider request. A cancelled summary
     * surfaces as status "aborted" or a thrown `CompactionError`; either way
     * the wait resolves `{ ok: false, reason: "aborted" }`.
     */
    async compact(
        customInstructions?: string,
        signal?: AbortSignal,
    ): Promise<SessionCompactResult> {
        const COMPACT_TIMEOUT_MS = 90_000;
        let lastCompaction: { tokensBefore: number; fromHook: boolean } | undefined;
        const wait = waitForEvent({
            timeoutMs: COMPACT_TIMEOUT_MS,
            subscribe: (onEvent) =>
                this.harness.events.on("compaction_end", (event) => {
                    if (event.status !== "completed") return;
                    // `compaction_end` reports the entry id, not its contents.
                    // Read the entry for tokensBefore / fromHook, which the
                    // desktop shows in the compaction toast.
                    void this.readCompactionEntry(event.entryId).then((entry) => {
                        // Missing entry is not success — leave the wait pending
                        // so `runCompact`'s classified `harness_error` is what
                        // the RPC reports, matching the toast.
                        if (entry === undefined) return;
                        lastCompaction = entry;
                        onEvent();
                    });
                }),
        });
        const onAbort = (): void => wait.cancel();
        if (signal) {
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener("abort", onAbort, { once: true });
            }
        }
        let failure: { reason: CompactionFailureReason; error: unknown } | undefined;
        this.runCompact({ kind: "manual", customInstructions, signal })
            .then((outcome) => {
                if (outcome.ok) return;
                // Record before cancelling so the failure path can tell a
                // classified rejection apart from a timeout.
                failure = outcome;
                log.error("compact():", outcome.reason, outcome.error);
                wait.cancel();
            })
            .catch((err: unknown) => {
                // Defensive: runCompact reports instead of throwing, but this
                // is fire-and-forget and must not surface as an unhandled
                // rejection if that ever changes.
                failure = { reason: classifyCompactFailure(err), error: err };
                log.error("compact():", err);
                wait.cancel();
            });
        const received = await wait.promise;
        signal?.removeEventListener("abort", onAbort);
        // `received` only reports how the wait ended. A `compaction_end` that
        // landed in the same tick as a cancel still populated `lastCompaction`,
        // and the compaction it describes is committed to the session — report
        // it rather than throwing away a compaction that actually happened.
        if (!received && !lastCompaction) {
            const reason: NonNullable<SessionCompactResult["reason"]> = failure
                ? failure.reason
                : signal?.aborted
                  ? "aborted"
                  : "timeout";
            if (reason === "timeout") {
                log.error("compact(): timed out after", COMPACT_TIMEOUT_MS, "ms");
            } else if (reason === "aborted") {
                log.error("compact(): aborted by caller");
            }
            return { ok: false, reason };
        }
        return {
            ok: true,
            tokensBefore: lastCompaction?.tokensBefore ?? 0,
            fromHook: lastCompaction?.fromHook ?? false,
        };
    }

    /**
     * Read a committed compaction entry's reportable figures.
     *
     * Never throws — a missing or mistyped entry returns undefined so the
     * caller can classify it. `runCompact` treats that as `harness_error`
     * rather than reporting success without a summary for the toast.
     * Accepts a null id so callers can pass an operation record's `tipId`
     * without a separate guard.
     */
    private async readCompactionEntry(
        entryId: string | null,
    ): Promise<{ tokensBefore: number; summaryChars: number; fromHook: boolean } | undefined> {
        if (entryId === null) return undefined;
        try {
            const entry = await this.getEntry(entryId);
            if (entry?.type !== "compaction") return undefined;
            return {
                tokensBefore: entry.tokensBefore,
                summaryChars: entry.summary.length,
                fromHook: entry.fromHook,
            };
        } catch (e) {
            log.debug("could not read compaction entry:", e);
            return undefined;
        }
    }
}
