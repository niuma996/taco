/**
 * Compaction interlock tests — real CompactionController driving CompactionPushAdapter.
 * Adapter unit tests fed events directly and passed while production bus never delivered (pi dispatches before_compaction only to hooks, not session.event bus). Real controller → adapter wiring catches regressions on either side or upstream channel changes; run_end check waits for lane idle without holding idle-owner during lane.compact().
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { asSessionId, asWorkspaceId } from "@taco-ai/protocol";
import {
    CompactionController,
    type CompactionLifecycleSignal,
} from "../../src/runtime/compaction/compactionController.ts";
import type {
    AgentLane,
    CompactionSettings,
    Entry,
    ExecutionToolContext,
} from "../../src/runtime/pi/types.ts";
import {
    type AgentHarness,
    CompactionError,
    LaneBusy,
    NothingToCompact,
    prepareCompaction,
    Result,
} from "../../src/runtime/pi/values.ts";
import { CompactionPushAdapter } from "../../src/server/compactionPushAdapter.ts";
import type { EmitPushFn } from "../../src/server/pushTypes.ts";

const CWD = asWorkspaceId("/tmp/ws");
const SESSION = asSessionId("sess-1");

/** Entry id the lane stub reports as the committed compaction; `getEntry` serves it. */
const COMPACTED_ENTRY_ID = "e1";
/** Summary length the committed entry carries, asserted on the finished frame. */
const COMPACTED_SUMMARY_CHARS = 1234;

/**
 * Prefix + tail whose tail exceeds the manual keep budget for a 900-token
 * session (270 tokens = 30% of usage), so `prepareCompaction` has a
 * prefix to summarize. An empty list is the "would retain everything" case.
 */
function compactableEntries(): Entry[] {
    const user = (id: string, parentId: string | null, seq: number, text: string): Entry =>
        ({
            type: "message",
            id,
            parentId,
            seq,
            timestamp: seq,
            message: {
                role: "user",
                content: [{ type: "text", text }],
                timestamp: seq,
            },
        }) as unknown as Entry;
    return [
        user("m0", null, 1, `old ${"x".repeat(8000)}`),
        user("m1", "m0", 2, `mid ${"x".repeat(8000)}`),
        user("m2", "m1", 3, `recent ${"y".repeat(200)}`),
    ];
}

/** Records every push frame the adapter emits, in order. */
function newAdapter(): {
    adapter: CompactionPushAdapter;
    frames: Array<{ method: string; params?: unknown }>;
} {
    const frames: Array<{ method: string; params?: unknown }> = [];
    const emit: EmitPushFn = (method, _cwd, _sid, params) => {
        frames.push({ method: String(method), params });
    };
    return { adapter: new CompactionPushAdapter(emit), frames };
}

/**
 * Controller wired to a harness stub whose `compact()` behaviour is scripted,
 * with the lifecycle sink pointed at a real adapter (mirroring how
 * AttachedSession forwards the signal onto the `session.event` stream).
 */
function newController(
    adapter: CompactionPushAdapter,
    compactImpl: () => Promise<unknown>,
    /**
     * When set, `lane.compact` answers with `Result.err(rejectWith)` instead of
     * a committed compaction — the shape `acceptCompaction` uses for admission
     * failures (`LaneBusy` / `NothingToCompact` / `Closed`).
     */
    rejectWith?: unknown,
    /**
     * Override the committed entry id the lane reports. A value `getEntry`
     * does not serve (including `null`) is the completed-but-unreadable path.
     */
    tipId: string | null = COMPACTED_ENTRY_ID,
    /**
     * Branch entries for the manual-cut preview. Default is a conversation
     * that `prepareCompaction` can actually cut; pass `[]` to exercise the
     * empty-summary refusal.
     */
    sessionEntries: Entry[] = compactableEntries(),
    waitForIdleImpl: (signal?: AbortSignal) => Promise<void> = async () => {},
    usedTokens = 900,
): {
    controller: CompactionController;
    pushed: CompactionSettings[];
    compactCalls: Array<{ customInstructions?: string; keepRecentTokens?: number } | undefined>;
    emitRunEnd: () => void;
    compactionEnded: Promise<void>;
} {
    let settleEnd: (() => void) | undefined;
    const compactionEnded = new Promise<void>((resolve) => {
        settleEnd = resolve;
    });
    const forward = (signal: CompactionLifecycleSignal): void => {
        adapter.handleSessionEvent(
            CWD,
            SESSION,
            signal.phase === "start"
                ? { type: "taco_compaction_start", tokensBefore: signal.tokensBefore }
                : {
                      type: "taco_compaction_end",
                      reason: signal.reason,
                      committed: signal.committed,
                  },
        );
        if (signal.phase === "end") settleEnd?.();
    };

    // Minimal event bus: the controller subscribes to run_end / compaction_end,
    // and the test needs to fire run_end to trigger a check. The settings pair
    // is what `syncSettings()` pushes through — recorded so tests can assert
    // the derived values without reaching into the controller.
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const pushed: CompactionSettings[] = [];
    const compactCalls: Array<
        { customInstructions?: string; keepRecentTokens?: number } | undefined
    > = [];
    let settings: CompactionSettings = {
        enabled: true,
        reserveTokens: 16_384,
        // compactableEntries() totals ~4,054 estimated tokens, so 2,000 cuts m0
        // during auto-compaction tests while still differing from syncSettings()'s 560.
        keepRecentTokens: 2_000,
    };
    const harness = {
        events: {
            on(type: string, listener: (event: unknown) => void) {
                const set = listeners.get(type) ?? [];
                set.push(listener);
                listeners.set(type, set);
                return () => {
                    listeners.set(
                        type,
                        (listeners.get(type) ?? []).filter((l) => l !== listener),
                    );
                };
            },
        },
        getCompactionSettings: async () => settings,
        setCompactionSettings: async (next: CompactionSettings) => {
            settings = next;
            pushed.push(next);
        },
    } as unknown as AgentHarness<ExecutionToolContext>;

    const lane = {
        name: "main",
        // Waiting returns before the controller invokes compact(). A real lane
        // must not hold an idle owner while compact() re-enters lane.command().
        waitForIdle: async (context: { abortSignal?: AbortSignal }) => {
            await waitForIdleImpl(context.abortSignal);
        },
        getModel: async () => ({ contextWindow: 1000 }),
        compact: async (options?: { customInstructions?: string; keepRecentTokens?: number }) => {
            compactCalls.push(options);
            // `rejectWith` models an admission refusal, which pi reports
            // before emitting `compaction_start`.
            if (rejectWith !== undefined) return Result.err(rejectWith);
            for (const listener of listeners.get("compaction_start") ?? []) {
                listener({ type: "compaction_start", lane: "main", reason: "manual" });
            }
            await compactImpl();
            // Emit `compaction_end` with inline stats when the stub represents a
            // verifiable commit; omitting it models a completed-but-unreported
            // event (`harness_error`).
            if (tipId === COMPACTED_ENTRY_ID) {
                for (const listener of listeners.get("compaction_end") ?? []) {
                    listener({
                        type: "compaction_end",
                        lane: "main",
                        reason: "manual",
                        status: "completed",
                        entryId: tipId,
                        tokensBefore: 100,
                        summaryChars: COMPACTED_SUMMARY_CHARS,
                        fromHook: true,
                    });
                }
            }
            return Result.ok({
                compaction: {
                    operationId: "op-1",
                    kind: "compaction" as const,
                    status: "completed" as const,
                    fromTipId: null,
                    tipId,
                    startedAt: 0,
                    endedAt: 1,
                },
            });
        },
    } as unknown as AgentLane;

    const controller = new CompactionController({
        harness,
        lane,
        compaction: { enabled: true, threshold: 0.7 },
        // 900 used of a 1000-token window by default, so the 0.7 threshold trips at 700.
        getContextUsage: async () => ({ usedTokens, model: { contextWindow: 1000 } }) as never,
        getSessionEntries: async () => sessionEntries,
        readGlobalConfig: () => ({}) as never,
        onLifecycle: forward,
    });
    controller.subscribe();

    return {
        controller,
        pushed,
        compactCalls,
        compactionEnded,
        emitRunEnd: () => {
            for (const listener of listeners.get("run_end") ?? []) listener({ type: "run_end" });
        },
    };
}

/**
 * Drive auto-compaction through the real public entry point — the `run_end`
 * event the controller subscribes to — and wait for the lifecycle `end`
 * signal rather than polling for push frames.
 */
async function runAutoCompact(
    emitRunEnd: () => void,
    compactionEnded: Promise<void>,
): Promise<void> {
    emitRunEnd();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            compactionEnded,
            new Promise<never>((_, reject) => {
                timeout = setTimeout(
                    () => reject(new Error("compaction end signal never arrived")),
                    5_000,
                );
            }),
        ]);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}

describe("compaction lifecycle interlock", () => {
    it("does not start a queued auto-compaction after Stop cancels before the idle wait begins", async () => {
        const { adapter, frames } = newAdapter();
        let compactCalls = 0;
        const { emitRunEnd, controller } = newController(adapter, async () => {
            compactCalls += 1;
        });

        emitRunEnd();
        controller.cancelAutoCompaction();
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(compactCalls, 0);
        assert.deepEqual(frames, []);
    });

    it("checks threshold and admits compaction only after waitForIdle resolves", async () => {
        const { adapter } = newAdapter();
        let releaseWait!: () => void;
        const waitForIdle = new Promise<void>((resolve) => {
            releaseWait = resolve;
        });
        let compactCalls = 0;
        let enteredWait!: () => void;
        const waitStarted = new Promise<void>((resolve) => {
            enteredWait = resolve;
        });
        const { emitRunEnd, compactionEnded } = newController(
            adapter,
            async () => {
                compactCalls += 1;
            },
            undefined,
            COMPACTED_ENTRY_ID,
            compactableEntries(),
            async () => {
                enteredWait();
                await waitForIdle;
            },
        );

        emitRunEnd();
        await waitStarted;
        assert.equal(compactCalls, 0, "must not compact while lane is still busy");
        releaseWait();
        await compactionEnded;
        assert.equal(compactCalls, 1);
    });

    it("cancels an automatic compaction while waiting for lane idleness", async () => {
        const { adapter, frames } = newAdapter();
        let compactCalls = 0;
        let enteredWait!: () => void;
        const waitStarted = new Promise<void>((resolve) => {
            enteredWait = resolve;
        });
        const { emitRunEnd, controller } = newController(
            adapter,
            async () => {
                compactCalls += 1;
            },
            undefined,
            COMPACTED_ENTRY_ID,
            compactableEntries(),
            (signal) =>
                new Promise<void>((_resolve, reject) => {
                    enteredWait();
                    signal?.addEventListener(
                        "abort",
                        () => reject(new DOMException("aborted", "AbortError")),
                        { once: true },
                    );
                }),
        );

        emitRunEnd();
        await waitStarted;
        controller.cancelAutoCompaction();
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(compactCalls, 0);
        assert.deepEqual(frames, []);
    });

    it("stays silent when auto-compaction loses the admission race", async () => {
        const { adapter, frames } = newAdapter();
        let compactCalls = 0;
        const { emitRunEnd, controller } = newController(
            adapter,
            async () => {},
            new LaneBusy({
                lane: "main",
                operationId: "op-0",
                operationKind: "run",
                message: "lane is busy",
            }),
        );
        const lane = (controller as unknown as { lane: { compact: () => Promise<unknown> } }).lane;
        const compact = lane.compact;
        lane.compact = async () => {
            compactCalls += 1;
            return compact();
        };

        emitRunEnd();
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(compactCalls, 1);
        assert.deepEqual(frames, [], "a lost race must not toast or freeze the input");
    });

    it("skips auto-compaction without calling lane.compact when nothing is cuttable", async () => {
        const { adapter, frames } = newAdapter();
        let compactCalls = 0;
        const shortEntry = {
            type: "message",
            id: "m0",
            parentId: null,
            seq: 1,
            timestamp: 1,
            message: {
                role: "user",
                content: [{ type: "text", text: "short message" }],
                timestamp: 1,
            },
        } as unknown as Entry;
        const { emitRunEnd, controller } = newController(
            adapter,
            async () => {
                compactCalls += 1;
            },
            undefined,
            COMPACTED_ENTRY_ID,
            [shortEntry],
        );
        const lane = (controller as unknown as { lane: { compact: () => Promise<unknown> } }).lane;
        const origCompact = lane.compact;
        lane.compact = async () => {
            compactCalls += 1;
            return origCompact();
        };

        emitRunEnd();
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.equal(compactCalls, 0);
        assert.deepEqual(frames, []);
    });

    it("engages the interlock while compaction runs", async () => {
        const { adapter, frames } = newAdapter();
        let seenDuringCompact: boolean | undefined;
        const { emitRunEnd, compactionEnded } = newController(adapter, async () => {
            // Observed mid-flight: the interlock must be engaged here, which is
            // what makes awaitCompactionEnd actually wait and the desktop freeze.
            seenDuringCompact = adapter.isCompressing(CWD, SESSION);
        });

        await runAutoCompact(emitRunEnd, compactionEnded);

        assert.equal(seenDuringCompact, true, "inflight must be set during compact()");
        assert.equal(frames[0]?.method, "session.compaction_started");
    });

    it("releases the interlock and still emits a finished frame when compaction throws", async () => {
        const { adapter, frames } = newAdapter();
        const { emitRunEnd, compactionEnded } = newController(adapter, async () => {
            throw new Error("summary failed");
        });

        await runAutoCompact(emitRunEnd, compactionEnded);

        // The whole point: no `session_compact` is emitted on this path, so
        // without the `finally` unwind the record would latch forever and every
        // later prompt would burn the full awaitCompactionEnd timeout.
        assert.equal(adapter.isCompressing(CWD, SESSION), false);
        assert.equal(await adapter.awaitCompactionEnd(CWD, SESSION, 50), true);
        assert.deepEqual(
            frames.map((f) => f.method),
            ["session.compaction_started", "session.compaction_finished"],
            "desktop must receive a finished frame so the input freeze lifts",
        );
    });

    it("classifies failure reason on the finished frame when compaction throws", async () => {
        const { adapter, frames } = newAdapter();
        const { emitRunEnd, compactionEnded } = newController(adapter, async () => {
            throw new Error("summary failed");
        });

        await runAutoCompact(emitRunEnd, compactionEnded);

        assert.equal(adapter.isCompressing(CWD, SESSION), false);
        const finished = frames.find((f) => f.method === "session.compaction_finished")?.params as
            | { failed?: boolean; reason?: string; failureMessage?: string }
            | undefined;
        assert.ok(finished, "finished frame must be emitted");
        assert.equal(finished.failed, true);
        assert.equal(finished.reason, "harness_error");
        assert.equal(finished.failureMessage, undefined);
    });

    // Each row is a different branch of `classifyCompactFailure` — the tag
    // match, the /cancel/i message match and the /nothing to compact/i match.
    for (const [kind, throwIt] of [
        [
            "busy",
            // pi 0.85 signals this as a tagged LaneBusy rather than a coded
            // AgentHarnessError. Note it is NOT a HarnessFault subclass, so
            // classification has to match on the tag.
            () =>
                new LaneBusy({
                    lane: "main",
                    operationId: "op-0",
                    operationKind: "run",
                    message: "lane is busy",
                }),
        ],
        ["cancelled", () => new Error("compaction cancelled by hook")],
        ["nothing", () => new Error("Nothing to compact")],
    ] as const) {
        it(`classifies '${kind}' reason when compaction throws`, async () => {
            const { adapter, frames } = newAdapter();
            const { emitRunEnd, compactionEnded } = newController(adapter, async () => {
                throw throwIt();
            });

            await runAutoCompact(emitRunEnd, compactionEnded);

            const finished = frames.find((f) => f.method === "session.compaction_finished")
                ?.params as
                | { failed?: boolean; reason?: string; failureMessage?: string }
                | undefined;
            assert.equal(finished?.failed, true);
            assert.equal(finished?.reason, kind);
            assert.equal(finished?.failureMessage, undefined);
        });
    }

    it("reports the committed summary on the successful finished frame", async () => {
        // End-to-end regression for the success signal: the controller has to
        // learn about the committed entry itself, because pi 0.85 emits no
        // `session_compact` event for the adapter to key off. Before this was
        // wired, every successful compaction reached the desktop as a failure.
        const { adapter, frames } = newAdapter();
        const { emitRunEnd, compactionEnded } = newController(adapter, async () => {});

        await runAutoCompact(emitRunEnd, compactionEnded);

        const finished = frames.find((f) => f.method === "session.compaction_finished")?.params as
            | {
                  failed?: boolean;
                  reason?: string;
                  failureMessage?: string;
                  summaryChars?: number;
                  fromHook?: boolean;
              }
            | undefined;
        assert.ok(finished, "finished frame must be emitted");
        assert.equal(finished.failed, false);
        assert.equal(finished.reason, undefined);
        assert.equal(finished.failureMessage, undefined);
        assert.equal(finished.summaryChars, COMPACTED_SUMMARY_CHARS);
        assert.equal(finished.fromHook, true);
    });

    it("classifies completed-but-unreadable as harness_error, matching the toast", async () => {
        // Regression: pi reporting status=completed with a tipId that
        // getEntry cannot serve used to return {ok:true} from runCompact
        // while the lifecycle end had no committed — RPC said success,
        // desktop toasted "compaction did not commit a summary".
        const { adapter, frames } = newAdapter();
        const { emitRunEnd, compactionEnded, controller } = newController(
            adapter,
            async () => {},
            undefined,
            "missing-entry",
        );

        await runAutoCompact(emitRunEnd, compactionEnded);

        const finished = frames.find((f) => f.method === "session.compaction_finished")?.params as
            | { failed?: boolean; reason?: string; failureMessage?: string }
            | undefined;
        assert.ok(finished, "finished frame must be emitted");
        assert.equal(finished.failed, true);
        assert.equal(finished.reason, "harness_error");
        assert.equal(finished.failureMessage, undefined);

        const rpc = await controller.compact();
        assert.equal(rpc.ok, false);
        assert.equal(rpc.reason, "harness_error");
    });
});

describe("CompactionController.syncSettings", () => {
    it("pushes threshold-derived settings onto the harness", async () => {
        const { adapter } = newAdapter();
        const { controller, pushed } = newController(adapter, async () => {});

        await controller.syncSettings();

        assert.equal(pushed.length, 1);
        // A 1000-token window at threshold 0.7: the trigger is 700, and both
        // derived budgets fall to their floors because the window is tiny
        // (reserve's 4096 floor, keep's ceiling of 0.8 x trigger = 560).
        assert.deepEqual(pushed[0], {
            enabled: true,
            reserveTokens: 4096,
            keepRecentTokens: 560,
            thresholdRatio: 0.7,
            tokenEstimator: "cjk-aware",
        });
    });

    it("skips the write when the derived settings are unchanged", async () => {
        const { adapter } = newAdapter();
        const { controller, pushed } = newController(adapter, async () => {});

        await controller.syncSettings();
        await controller.syncSettings();

        // `setCompactionSettings` emits a config_update event, so an
        // unconditional write would broadcast on every attach regardless of
        // whether anything actually moved.
        assert.equal(pushed.length, 1);
    });

    it("re-derives after invalidate() but still absorbs an unchanged value", async () => {
        const { adapter } = newAdapter();
        const { controller, pushed } = newController(adapter, async () => {});

        await controller.syncSettings();
        controller.invalidate();
        // invalidate() is fire-and-forget — let the settings push settle.
        await new Promise((resolve) => setTimeout(resolve, 0));

        assert.equal(pushed.length, 1, "the comparison guard must absorb the re-push");
    });
});

describe("session.compact failure classification", () => {
    it("reports `nothing` for a tagged NothingToCompact", async () => {
        const { adapter } = newAdapter();
        const { controller } = newController(
            adapter,
            async () => {},
            new NothingToCompact({ lane: "main", message: "lane has nothing to compact" }),
        );

        const result = await controller.compact();

        assert.equal(result.ok, false);
        assert.equal(result.reason, "nothing");
    });

    it("reads CompactionError.code instead of its message", async () => {
        const { adapter } = newAdapter();
        const { controller } = newController(adapter, async () => {
            // Deliberately worded so the message-sniffing backstop would
            // disagree: the structured code is the only correct signal.
            throw new CompactionError("aborted", "the request was stopped");
        });

        const result = await controller.compact();

        assert.equal(result.ok, false);
        assert.equal(result.reason, "aborted");
    });

    it("still classifies a bare Error through its message", async () => {
        const { adapter } = newAdapter();
        const { controller } = newController(adapter, async () => {
            throw new Error("Nothing to compact");
        });

        const result = await controller.compact();

        assert.equal(result.ok, false);
        assert.equal(result.reason, "nothing");
    });

    it("passes manual keepRecentTokens to lane.compact without mutating shared settings", async () => {
        const { adapter } = newAdapter();
        const { controller, pushed, compactCalls } = newController(adapter, async () => {});
        await controller.syncSettings();
        const autoKeep = pushed.at(-1)?.keepRecentTokens;
        assert.equal(autoKeep, 560); // 1000-token window at 0.7

        const result = await controller.compact();
        assert.equal(result.ok, true);
        // compactableEntries() totals 4054 estimated tokens (2001 + 2001 + 52) →
        // 30% manual keep = 1216; passed per-call without mutating shared settings.
        assert.deepEqual(
            pushed.map((s) => s.keepRecentTokens),
            [560],
        );
        assert.deepEqual(compactCalls, [{ keepRecentTokens: 1216 }]);
    });

    it("reports nothing without mutating settings when the cut would summarize zero messages", async () => {
        const { adapter, frames } = newAdapter();
        const { controller, pushed } = newController(
            adapter,
            async () => {
                throw new Error("lane.compact must not run on an empty cut");
            },
            undefined,
            COMPACTED_ENTRY_ID,
            [],
        );
        await controller.syncSettings();

        const result = await controller.compact();

        assert.equal(result.ok, false);
        assert.equal(result.reason, "nothing");
        const finished = frames.find((f) => f.method === "session.compaction_finished")?.params as
            | { failed?: boolean; reason?: string }
            | undefined;
        assert.equal(finished?.failed, true);
        assert.equal(finished?.reason, "nothing");
        assert.deepEqual(
            pushed.map((s) => s.keepRecentTokens),
            [560],
        );
    });

    it("still compacts a single-turn session whose prefix lives in turnPrefixMessages", async () => {
        // Session 01a0b563: one user turn, then a long assistant/toolResult
        // chain. The cut splits that turn, so messagesToSummarize is empty and
        // the prefix is in turnPrefixMessages. Refusing that is a false nothing.
        const msg = (
            id: string,
            parentId: string | null,
            seq: number,
            role: string,
            text: string,
        ) =>
            ({
                type: "message",
                id,
                parentId,
                seq,
                timestamp: seq,
                message: {
                    role,
                    content: [{ type: "text", text }],
                    timestamp: seq,
                },
            }) as unknown as Entry;
        const entries = [
            msg("u0", null, 1, "user", "go"),
            msg("a0", "u0", 2, "assistant", `early ${"x".repeat(8000)}`),
            msg("a1", "a0", 3, "assistant", `kept ${"y".repeat(200)}`),
        ];
        const { adapter } = newAdapter();
        const { controller, pushed, compactCalls } = newController(
            adapter,
            async () => {},
            undefined,
            COMPACTED_ENTRY_ID,
            entries,
        );
        await controller.syncSettings();

        const result = await controller.compact();
        assert.equal(result.ok, true);
        // Total estimated tokens = 1 + 2002 + 52 = 2055 → 30% = 616.
        assert.deepEqual(
            pushed.map((s) => s.keepRecentTokens),
            [560],
        );
        assert.deepEqual(compactCalls, [{ keepRecentTokens: 616 }]);
    });

    it("compacts even when provider usage.totalTokens dwarfs chars/4 message estimates", async () => {
        // Regression: custom Anthropic gateways report full system prompt + tool
        // schemas (and sometimes double-counted cache tokens) in usage.totalTokens,
        // while findCutPoint accumulates chars/4 over session entries only.
        // Sizing manual keep from provider usedTokens (45k → keep=13.5k) caused
        // findCutPoint on short Chinese turns (~100 chars/4 tokens) to keep
        // everything and falsely fail with NothingToCompact.
        const msg = (
            id: string,
            parentId: string | null,
            seq: number,
            role: string,
            text: string,
        ) =>
            ({
                type: "message",
                id,
                parentId,
                seq,
                timestamp: seq,
                message: {
                    role,
                    content: [{ type: "text", text }],
                    timestamp: seq,
                },
            }) as unknown as Entry;
        const entries = [
            msg("u0", null, 1, "user", "请帮我分析一下这个自定义 Anthropic 网关的压缩问题"),
            msg(
                "a0",
                "u0",
                2,
                "assistant",
                "好的，我来检查一下 compactionController 的切分逻辑和 token 估算口径。",
            ),
            msg("u1", "a0", 3, "user", "为什么 OpenAI 协议网关没这个问题？"),
            msg(
                "a1",
                "u1",
                4,
                "assistant",
                "因为两个协议在 usage 上报和缓存字段累加方式上存在差异。",
            ),
        ];
        const { adapter } = newAdapter();
        const { controller, pushed, compactCalls } = newController(
            adapter,
            async () => {},
            undefined,
            COMPACTED_ENTRY_ID,
            entries,
            async () => {},
            45_000,
        );
        await controller.syncSettings();

        const result = await controller.compact();
        assert.equal(result.ok, true);
        assert.equal(pushed.length, 1);
        const manualKeep = compactCalls[0]?.keepRecentTokens;
        assert.ok(
            manualKeep !== undefined && manualKeep < 50,
            `unexpected keep=${String(manualKeep)}`,
        );
        assert.equal(pushed[0]?.keepRecentTokens, 560);
    });

    it("tightens manual keep when 30% would retain a single turn with a short reply", async () => {
        const msg = (
            id: string,
            parentId: string | null,
            seq: number,
            role: string,
            text: string,
        ) =>
            ({
                type: "message",
                id,
                parentId,
                seq,
                timestamp: seq,
                message: {
                    role,
                    content: [{ type: "text", text }],
                    timestamp: seq,
                },
            }) as unknown as Entry;
        // user is 200 est tokens, assistant is 5 est tokens; 30% of 205 = 61 > 5,
        // so the initial cut lands at index 0. Manual compact must tighten to 1
        // so the user prefix is summarized and the assistant reply is retained.
        const entries = [
            msg("u0", null, 1, "user", "x".repeat(800)),
            msg("a0", "u0", 2, "assistant", "y".repeat(20)),
        ];
        const { adapter } = newAdapter();
        const { controller, pushed, compactCalls } = newController(
            adapter,
            async () => {},
            undefined,
            COMPACTED_ENTRY_ID,
            entries,
        );
        await controller.syncSettings();

        const result = await controller.compact();
        assert.equal(result.ok, true);
        assert.deepEqual(
            pushed.map((s) => s.keepRecentTokens),
            [560],
        );
        assert.deepEqual(compactCalls, [{ keepRecentTokens: 1 }]);
    });

    it("still reports nothing for a lone user message with no reply", async () => {
        const entries = [
            {
                type: "message",
                id: "u0",
                parentId: null,
                seq: 1,
                timestamp: 1,
                message: {
                    role: "user",
                    content: [{ type: "text", text: "hello" }],
                    timestamp: 1,
                },
            } as unknown as Entry,
        ];
        const { adapter } = newAdapter();
        const { controller, pushed } = newController(
            adapter,
            async () => {
                throw new Error("lane.compact must not run on a single-entry session");
            },
            undefined,
            COMPACTED_ENTRY_ID,
            entries,
        );
        await controller.syncSettings();

        const result = await controller.compact();
        assert.equal(result.ok, false);
        assert.equal(result.reason, "nothing");
        assert.deepEqual(
            pushed.map((s) => s.keepRecentTokens),
            [560],
        );
    });

    it("auto-compaction tightens keepRecentTokens temporarily when default window budget leaves nothing to cut", async () => {
        const msg = (
            id: string,
            parentId: string | null,
            seq: number,
            role: "user" | "assistant",
            text: string,
        ): Entry =>
            ({
                type: "message",
                id,
                parentId,
                seq,
                timestamp: seq,
                message: {
                    role,
                    content: [{ type: "text", text }],
                    timestamp: seq,
                },
            }) as unknown as Entry;
        // 4 messages totaling ~8,000 est tokens — >= MIN_ADAPTIVE_AUTO_MESSAGES/TOKENS,
        // yet below the 100k-window keepRecentTokens=35,000 if un-tightened.
        const entries = [
            msg("u0", null, 1, "user", "a".repeat(8_000)),
            msg("a0", "u0", 2, "assistant", "b".repeat(8_000)),
            msg("u1", "a0", 3, "user", "c".repeat(8_000)),
            msg("a1", "u1", 4, "assistant", "d".repeat(8_000)),
        ];
        const { adapter, frames } = newAdapter();
        let compactCallsCount = 0;
        const { controller, pushed, compactCalls, emitRunEnd, compactionEnded } = newController(
            adapter,
            async () => {
                compactCallsCount += 1;
            },
            undefined,
            COMPACTED_ENTRY_ID,
            entries,
            async () => {},
            900,
        );
        // Raise keepRecentTokens above 8,000 so default preparation cuts 0 messages.
        const harness = (controller as unknown as { harness: AgentHarness<ExecutionToolContext> })
            .harness;
        await harness.setCompactionSettings(
            { enabled: true, reserveTokens: 16_384, keepRecentTokens: 44_800 },
            undefined as never,
        );
        pushed.length = 0;

        emitRunEnd();
        await compactionEnded;
        await new Promise((resolve) => setImmediate(resolve));

        assert.equal(compactCallsCount, 1);
        assert.equal(frames[0]?.method, "session.compaction_started");
        assert.equal(frames[1]?.method, "session.compaction_finished");
        // Tightened override is passed per call without mutating shared settings.
        assert.equal(pushed.length, 0);
        const overrideKeep = compactCalls[0]?.keepRecentTokens;
        assert.ok(overrideKeep !== undefined && overrideKeep < 44_800);
    });

    it("prepareCompaction cuts before trailing tool batch instead of collapsing to index 0", () => {
        const msg = (
            id: string,
            parentId: string | null,
            seq: number,
            message: Record<string, unknown>,
        ): Entry =>
            ({
                type: "message",
                id,
                parentId,
                seq,
                timestamp: seq,
                message,
            }) as unknown as Entry;
        const entries = [
            msg("u0", null, 1, {
                role: "user",
                content: [{ type: "text", text: "first" }],
                timestamp: 1,
            }),
            msg("a0", "u0", 2, {
                role: "assistant",
                content: [{ type: "text", text: "reply" }],
                timestamp: 2,
            }),
            msg("u1", "a0", 3, {
                role: "user",
                content: [{ type: "text", text: "second" }],
                timestamp: 3,
            }),
            msg("a1", "u1", 4, {
                role: "assistant",
                content: [{ type: "toolCall", id: "tc1", name: "shell", arguments: {} }],
                timestamp: 4,
            }),
            msg("t1", "a1", 5, {
                role: "toolResult",
                toolCallId: "tc1",
                toolName: "shell",
                content: [{ type: "text", text: "z".repeat(80_000) }],
                isError: false,
                timestamp: 5,
            }),
        ];
        const prepared = prepareCompaction(entries, {
            enabled: true,
            reserveTokens: 16_384,
            keepRecentTokens: 100,
        });
        assert.equal(prepared.ok, true);
        assert.ok(prepared.value !== undefined);
        assert.equal(prepared.value.messagesToSummarize.length, 2);
        assert.equal(prepared.value.isSplitTurn, true);
        assert.equal(prepared.value.turnPrefixMessages.length, 1);
        assert.equal(prepared.value.retainedTail.length, 2);
    });

    function newMidRunHarness(opts?: {
        getContextUsage?: () => Promise<{ usedTokens: number; model: { contextWindow: number } }>;
    }) {
        const { adapter, frames } = newAdapter();
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        const emit = (type: string, event: unknown): void => {
            for (const listener of listeners.get(type) ?? []) listener(event);
        };
        const lifecycleSignals: CompactionLifecycleSignal[] = [];
        const harness = {
            events: {
                on(type: string, listener: (event: unknown) => void) {
                    const list = listeners.get(type) ?? [];
                    list.push(listener);
                    listeners.set(type, list);
                    return () => {
                        listeners.set(
                            type,
                            (listeners.get(type) ?? []).filter((l) => l !== listener),
                        );
                    };
                },
            },
            getCompactionSettings: async () => ({
                enabled: true,
                reserveTokens: 16_384,
                keepRecentTokens: 2_000,
            }),
            setCompactionSettings: async () => {},
        } as unknown as AgentHarness<ExecutionToolContext>;
        const lane = {
            name: "main",
            waitForIdle: async () => {},
            getModel: async () => ({ contextWindow: 128_000 }),
            compact: async () => {
                emit("compaction_start", {
                    type: "compaction_start",
                    lane: "main",
                    reason: "manual",
                });
                emit("compaction_end", {
                    type: "compaction_end",
                    lane: "main",
                    reason: "manual",
                    status: "completed",
                    entryId: COMPACTED_ENTRY_ID,
                    tokensBefore: 98_000,
                    summaryChars: COMPACTED_SUMMARY_CHARS,
                    fromHook: false,
                });
                return Result.ok({
                    compaction: {
                        operationId: "op-manual",
                        kind: "compaction" as const,
                        status: "completed" as const,
                        fromTipId: null,
                        tipId: COMPACTED_ENTRY_ID,
                        startedAt: 0,
                        endedAt: 1,
                    },
                });
            },
        } as unknown as AgentLane;
        const controller = new CompactionController({
            harness,
            lane,
            compaction: { enabled: true, threshold: 0.7 },
            getContextUsage:
                opts?.getContextUsage ??
                (async () => ({ usedTokens: 98_000, model: { contextWindow: 128_000 } })),
            getSessionEntries: async () => compactableEntries(),
            onLifecycle: (signal) => {
                lifecycleSignals.push(signal);
                adapter.handleSessionEvent(
                    CWD,
                    SESSION,
                    signal.phase === "start"
                        ? { type: "taco_compaction_start", tokensBefore: signal.tokensBefore }
                        : {
                              type: "taco_compaction_end",
                              reason: signal.reason,
                              committed: signal.committed,
                              ...(signal.silent ? { silent: true } : {}),
                          },
                );
            },
        });
        const disposers = controller.subscribe();
        return { controller, adapter, frames, lifecycleSignals, emit, disposers };
    }

    async function flushLifecycle(): Promise<void> {
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
    }

    it("bridges completed run-internal overflow and threshold compactions synchronously with inline compaction_end stats", async () => {
        for (const reason of ["overflow", "threshold"] as const) {
            const { frames, emit } = newMidRunHarness();
            emit("turn_end", {
                type: "turn_end",
                lane: "main",
                message: { usage: { totalTokens: 96_500 } },
            });
            emit("compaction_start", { type: "compaction_start", lane: "main", reason });
            assert.deepEqual(
                frames.map((f) => f.method),
                ["session.compaction_started"],
                "start must emit synchronously before compaction_end",
            );
            assert.equal((frames[0]?.params as { tokensBefore: number }).tokensBefore, 96_500);

            emit("compaction_end", {
                type: "compaction_end",
                lane: "main",
                reason,
                status: "completed",
                entryId: COMPACTED_ENTRY_ID,
                tokensBefore: 98_000,
                summaryChars: COMPACTED_SUMMARY_CHARS,
                fromHook: false,
            });

            assert.deepEqual(
                frames.map((f) => f.method),
                ["session.compaction_started", "session.compaction_finished"],
            );
            assert.deepEqual(
                {
                    failed: (frames[1]?.params as { failed: boolean }).failed,
                    summaryChars: (frames[1]?.params as { summaryChars: number }).summaryChars,
                    tokensBefore: (frames[1]?.params as { tokensBefore: number }).tokensBefore,
                },
                { failed: false, summaryChars: COMPACTED_SUMMARY_CHARS, tokensBefore: 98_000 },
            );
        }
    });

    it("reports failed run-internal compaction as harness_error and closes declined/aborted silently", async () => {
        const failedCase = newMidRunHarness();
        failedCase.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "overflow",
        });
        failedCase.emit("compaction_end", {
            type: "compaction_end",
            lane: "main",
            reason: "overflow",
            status: "failed",
        });
        assert.deepEqual(
            failedCase.frames.map((f) => f.method),
            ["session.compaction_started", "session.compaction_finished"],
        );
        const failedParams = failedCase.frames[1]?.params as { failed: boolean; reason?: string };
        assert.equal(failedParams.failed, true);
        assert.equal(failedParams.reason, "harness_error");

        for (const status of ["declined", "aborted"] as const) {
            const { frames, emit } = newMidRunHarness();
            emit("compaction_start", {
                type: "compaction_start",
                lane: "main",
                reason: "overflow",
            });
            emit("compaction_end", {
                type: "compaction_end",
                lane: "main",
                reason: "overflow",
                status,
            });
            assert.deepEqual(
                frames.map((f) => f.method),
                ["session.compaction_started", "session.compaction_finished"],
            );
            const finished = frames[1]?.params as {
                failed: boolean;
                silent?: boolean;
                reason?: string;
                failureMessage?: string;
            };
            assert.equal(finished.failed, true);
            assert.equal(finished.silent, true);
            assert.equal(finished.reason, undefined);
            assert.equal(finished.failureMessage, undefined);
        }
    });

    it("closes an open run-internal compaction on fault and on disposer teardown", async () => {
        const faultCase = newMidRunHarness();
        faultCase.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "overflow",
        });
        const faultWait = faultCase.adapter.awaitCompactionEnd(CWD, SESSION, 1_000);
        faultCase.emit("fault", { type: "fault", code: "storage", message: "boom" });
        assert.equal(faultCase.adapter.isCompressing(CWD, SESSION), false);
        assert.equal(await faultWait, true);
        assert.deepEqual(
            {
                failed: (faultCase.frames[1]?.params as { failed: boolean }).failed,
                reason: (faultCase.frames[1]?.params as { reason?: string }).reason,
            },
            { failed: true, reason: "harness_error" },
        );

        const disposeCase = newMidRunHarness();
        disposeCase.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "threshold",
        });
        const disposeWait = disposeCase.adapter.awaitCompactionEnd(CWD, SESSION, 1_000);
        for (const dispose of disposeCase.disposers) dispose();
        assert.equal(disposeCase.adapter.isCompressing(CWD, SESSION), false);
        assert.equal(await disposeWait, true);
        const disposedFinished = disposeCase.frames[1]?.params as {
            failed: boolean;
            silent?: boolean;
            reason?: string;
            failureMessage?: string;
        };
        assert.equal(disposedFinished.failed, true);
        assert.equal(disposedFinished.silent, true);
        assert.equal(disposedFinished.reason, undefined);
        assert.equal(disposedFinished.failureMessage, undefined);
    });

    it("prevents runCompact from clobbering an active run-internal compaction", async () => {
        const activeCase = newMidRunHarness();
        activeCase.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "overflow",
        });
        const busyResult = await activeCase.controller.compact();
        assert.deepEqual(busyResult, { ok: false, reason: "busy" });
        assert.equal(activeCase.adapter.isCompressing(CWD, SESSION), true);
        assert.deepEqual(
            activeCase.frames.map((f) => f.method),
            ["session.compaction_started"],
        );
    });

    it("does not double-emit manual compaction events owned by runCompact()", async () => {
        const { controller, frames } = newMidRunHarness();
        const result = await controller.compact();
        await flushLifecycle();
        assert.equal(result.ok, true);
        assert.deepEqual(
            frames.map((f) => f.method),
            ["session.compaction_started", "session.compaction_finished"],
        );
    });

    it("handles a run-internal compaction during readTokensBefore and blocks concurrent runCompact", async () => {
        let releaseUsage!: () => void;
        const usageGate = new Promise<void>((resolve) => {
            releaseUsage = resolve;
        });
        const interleave = newMidRunHarness({
            getContextUsage: async () => {
                await usageGate;
                return { usedTokens: 50_000, model: { contextWindow: 100_000 } };
            },
        });
        const manualPromise = interleave.controller.compact();
        await flushLifecycle();
        interleave.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "overflow",
        });
        interleave.emit("compaction_end", {
            type: "compaction_end",
            lane: "main",
            reason: "overflow",
            status: "completed",
            entryId: COMPACTED_ENTRY_ID,
            tokensBefore: 98_000,
            summaryChars: COMPACTED_SUMMARY_CHARS,
            fromHook: false,
        });
        assert.deepEqual(
            interleave.frames.map((f) => f.method),
            ["session.compaction_started", "session.compaction_finished"],
            "run-internal compaction finishes synchronously with inline stats",
        );
        releaseUsage();
        const manualResult = await manualPromise;
        await flushLifecycle();
        assert.equal(manualResult.ok, true);
        assert.deepEqual(
            interleave.frames.map((f) => f.method),
            [
                "session.compaction_started",
                "session.compaction_finished",
                "session.compaction_started",
                "session.compaction_finished",
            ],
        );

        let releaseSlowUsage!: () => void;
        const slowUsageGate = new Promise<void>((resolve) => {
            releaseSlowUsage = resolve;
        });
        const concurrent = newMidRunHarness({
            getContextUsage: async () => {
                await slowUsageGate;
                return { usedTokens: 50_000, model: { contextWindow: 100_000 } };
            },
        });
        const first = concurrent.controller.compact();
        const second = await concurrent.controller.compact();
        assert.deepEqual(second, { ok: false, reason: "busy" });
        releaseSlowUsage();
        assert.equal((await first).ok, true);
        await flushLifecycle();
        assert.deepEqual(
            concurrent.frames.map((f) => f.method),
            ["session.compaction_started", "session.compaction_finished"],
        );
    });

    it("resets lastObservedTokens after manual commit and preserves it after non-completed run-internal end", async () => {
        const committed = newMidRunHarness();
        committed.emit("turn_end", {
            type: "turn_end",
            lane: "main",
            message: { role: "assistant", usage: { totalTokens: 77_000 } },
        });
        assert.equal((await committed.controller.compact()).ok, true);
        await flushLifecycle();
        committed.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "threshold",
        });
        const afterCommitStart = committed.frames.filter(
            (f) => f.method === "session.compaction_started",
        )[1]?.params as { tokensBefore: number };
        assert.equal(afterCommitStart.tokensBefore, 0);

        const declined = newMidRunHarness();
        declined.emit("turn_end", {
            type: "turn_end",
            lane: "main",
            message: { role: "assistant", usage: { totalTokens: 66_000 } },
        });
        declined.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "threshold",
        });
        declined.emit("compaction_end", {
            type: "compaction_end",
            lane: "main",
            reason: "threshold",
            status: "declined",
        });
        declined.emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "threshold",
        });
        const afterDeclineStart = declined.frames.filter(
            (f) => f.method === "session.compaction_started",
        )[1]?.params as { tokensBefore: number };
        assert.equal(afterDeclineStart.tokensBefore, 66_000);
    });
});

describe("CompactionController.awaitCompactionSettled", () => {
    function emitManualCompactOk(emit: (type: string, event: unknown) => void) {
        emit("compaction_start", {
            type: "compaction_start",
            lane: "main",
            reason: "manual",
        });
        emit("compaction_end", {
            type: "compaction_end",
            lane: "main",
            reason: "manual",
            status: "completed",
            entryId: COMPACTED_ENTRY_ID,
            tokensBefore: 98_000,
            summaryChars: COMPACTED_SUMMARY_CHARS,
            fromHook: false,
        });
        return Result.ok({
            compaction: {
                operationId: "op-manual",
                kind: "compaction" as const,
                status: "completed" as const,
                fromTipId: null,
                tipId: COMPACTED_ENTRY_ID,
                startedAt: 0,
                endedAt: 1,
            },
        });
    }

    function createWaitHarness(opts?: {
        compactImpl?: (emit: (type: string, event: unknown) => void) => Promise<unknown>;
        waitForIdleImpl?: (ctx: { signal?: AbortSignal }) => Promise<void>;
        getContextUsage?: () => Promise<{ usedTokens: number; model: { contextWindow: number } }>;
    }) {
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        const emit = (type: string, event: unknown): void => {
            for (const listener of listeners.get(type) ?? []) listener(event);
        };
        const harness = {
            events: {
                on(type: string, listener: (event: unknown) => void) {
                    const list = listeners.get(type) ?? [];
                    list.push(listener);
                    listeners.set(type, list);
                    return () => {
                        listeners.set(
                            type,
                            (listeners.get(type) ?? []).filter((l) => l !== listener),
                        );
                    };
                },
            },
            getCompactionSettings: async () => ({
                enabled: true,
                reserveTokens: 16_384,
                keepRecentTokens: 2_000,
            }),
            setCompactionSettings: async () => {},
        } as unknown as AgentHarness<ExecutionToolContext>;
        const lane = {
            name: "main",
            waitForIdle: async (ctx: { signal?: AbortSignal }) => {
                if (opts?.waitForIdleImpl) {
                    await opts.waitForIdleImpl(ctx);
                }
            },
            getModel: async () => ({ contextWindow: 128_000 }),
            compact: async () => {
                if (opts?.compactImpl) {
                    return await opts.compactImpl(emit);
                }
                return emitManualCompactOk(emit);
            },
        } as unknown as AgentLane;
        const controller = new CompactionController({
            harness,
            lane,
            compaction: { enabled: true, threshold: 0.7 },
            getContextUsage:
                opts?.getContextUsage ??
                (async () => ({ usedTokens: 98_000, model: { contextWindow: 128_000 } })),
            getSessionEntries: async () => compactableEntries(),
        });
        const disposers = controller.subscribe();
        return { controller, emit, disposers };
    }

    it("resolves true immediately when no compaction is running", async () => {
        const { controller, disposers } = createWaitHarness();
        try {
            assert.equal(await controller.awaitCompactionSettled(), true);
        } finally {
            for (const d of disposers) d();
        }
    });

    it("cancels queued pre-admission auto-compaction checks when cancelPendingAuto is true", async () => {
        let compactCalls = 0;
        let idleStarted!: () => void;
        const idleStartedPromise = new Promise<void>((resolve) => {
            idleStarted = resolve;
        });
        const { controller, emit, disposers } = createWaitHarness({
            waitForIdleImpl: (ctx) =>
                new Promise<void>((_resolve, reject) => {
                    idleStarted();
                    ctx.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                        once: true,
                    });
                }),
            compactImpl: async () => {
                compactCalls += 1;
                return Result.err(
                    new LaneBusy({
                        lane: "main",
                        operationId: "x",
                        operationKind: "run",
                        message: "busy",
                    }),
                );
            },
        });
        try {
            emit("run_end", { type: "run_end", lane: "main" });
            await idleStartedPromise;
            const settled = await controller.awaitCompactionSettled({
                timeoutMs: 200,
                cancelPendingAuto: true,
            });
            assert.equal(settled, true);
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(compactCalls, 0);
        } finally {
            for (const d of disposers) d();
        }
    });

    it("waits for an in-flight manual/auto runCompact to finish before resolving true", async () => {
        let releaseCompact!: () => void;
        const compactGate = new Promise<void>((resolve) => {
            releaseCompact = resolve;
        });
        let compactEntered!: () => void;
        const compactEnteredPromise = new Promise<void>((resolve) => {
            compactEntered = resolve;
        });
        const { controller, disposers } = createWaitHarness({
            compactImpl: async (emit) => {
                compactEntered();
                await compactGate;
                return emitManualCompactOk(emit);
            },
        });
        try {
            const compactPromise = controller.compact();
            await compactEnteredPromise;
            let resolved = false;
            const waitPromise = controller
                .awaitCompactionSettled({ timeoutMs: 2_000 })
                .then((r) => {
                    resolved = true;
                    return r;
                });
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(resolved, false);
            releaseCompact();
            assert.equal(await waitPromise, true);
            assert.equal((await compactPromise).ok, true);
        } finally {
            for (const d of disposers) d();
        }
    });

    it("waits for run-internal compaction to close on compaction_end or fault", async () => {
        const completed = createWaitHarness();
        try {
            completed.emit("compaction_start", {
                type: "compaction_start",
                lane: "main",
                reason: "threshold",
            });
            let done = false;
            const waiter = completed.controller
                .awaitCompactionSettled({ timeoutMs: 2_000 })
                .then((r) => {
                    done = true;
                    return r;
                });
            await new Promise((resolve) => setTimeout(resolve, 15));
            assert.equal(done, false);
            completed.emit("compaction_end", {
                type: "compaction_end",
                lane: "main",
                reason: "threshold",
                status: "completed",
                entryId: COMPACTED_ENTRY_ID,
                tokensBefore: 98_000,
                summaryChars: COMPACTED_SUMMARY_CHARS,
                fromHook: false,
            });
            assert.equal(await waiter, true);
        } finally {
            for (const d of completed.disposers) d();
        }

        const faulted = createWaitHarness();
        try {
            faulted.emit("compaction_start", {
                type: "compaction_start",
                lane: "main",
                reason: "threshold",
            });
            const waiter = faulted.controller.awaitCompactionSettled({ timeoutMs: 2_000 });
            faulted.emit("fault", { type: "fault", code: "storage", message: "boom" });
            assert.equal(await waiter, true);
        } finally {
            for (const d of faulted.disposers) d();
        }
    });

    it("resolves false on caller abort without aborting the in-flight compaction", async () => {
        let releaseCompact!: () => void;
        const compactGate = new Promise<void>((resolve) => {
            releaseCompact = resolve;
        });
        let compactEntered!: () => void;
        const compactEnteredPromise = new Promise<void>((resolve) => {
            compactEntered = resolve;
        });
        const { controller, disposers } = createWaitHarness({
            compactImpl: async (emit) => {
                compactEntered();
                await compactGate;
                return emitManualCompactOk(emit);
            },
        });
        try {
            const compactPromise = controller.compact();
            await compactEnteredPromise;
            const ac = new AbortController();
            const waiter = controller.awaitCompactionSettled({
                timeoutMs: 5_000,
                signal: ac.signal,
            });
            ac.abort();
            assert.equal(await waiter, false);
            releaseCompact();
            assert.equal((await compactPromise).ok, true);
        } finally {
            for (const d of disposers) d();
        }
    });

    it("resolves false when timeoutMs expires before compaction finishes", async () => {
        const stuck = createWaitHarness();
        try {
            stuck.emit("compaction_start", {
                type: "compaction_start",
                lane: "main",
                reason: "threshold",
            });
            const res = await stuck.controller.awaitCompactionSettled({ timeoutMs: 30 });
            assert.equal(res, false);
        } finally {
            for (const d of stuck.disposers) d();
        }
    });
});
