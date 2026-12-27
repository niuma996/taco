import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import {
    NO_MESSAGES_TO_SUMMARIZE,
    type SummaryRequester,
    summarizeCompaction,
} from "../../src/runtime/compaction/compactionSummarizer.ts";
import type {
    AgentMessage,
    CompactionPreparation,
    Model,
    Models,
} from "../../src/runtime/pi/types.ts";
import {
    estimateCjkAwareTextTokens,
    InMemoryTelemetryContext,
    withTelemetryContext,
} from "../../src/runtime/pi/values.ts";

function fakeUsage(input: number, output: number): Usage {
    return {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
}

function fakeResponse(text: string, input = 100, output = 40): AssistantMessage {
    return {
        role: "assistant",
        content: [{ type: "text", text }],
        api: "anthropic-messages",
        provider: "custom",
        model: "claude",
        usage: fakeUsage(input, output),
        stopReason: "stop",
        timestamp: Date.now(),
    };
}

function textMsg(role: "user" | "assistant", text: string): AgentMessage {
    return {
        role,
        content: [{ type: "text", text }],
        timestamp: Date.now(),
    } as AgentMessage;
}

function toolResultMsg(text: string): AgentMessage {
    return {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "read",
        isError: false,
        content: [{ type: "text", text }],
        timestamp: Date.now(),
    } as AgentMessage;
}

function basePrep(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
    return {
        messagesToSummarize: [textMsg("user", "hello"), textMsg("assistant", "hi")],
        turnPrefixMessages: [],
        retainedTail: [],
        isSplitTurn: false,
        tokensBefore: 500,
        previousSummary: undefined,
        fileOps: { read: new Set(), edited: new Set(), written: new Set() },
        settings: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1000 },
        ...overrides,
    };
}

describe("CJK-aware token estimation", () => {
    it("weights CJK characters much higher than ASCII", () => {
        const ascii = estimateCjkAwareTextTokens("a".repeat(100));
        const cjk = estimateCjkAwareTextTokens("中".repeat(100));
        assert.equal(ascii, 25);
        assert.equal(cjk, 125);
    });
});

describe("summarizeCompaction", () => {
    it("returns NO_MESSAGES_TO_SUMMARIZE when both message pools are empty", async () => {
        const model = {
            id: "claude",
            reasoning: false,
            contextWindow: 128_000,
            maxTokens: 4_096,
        } as unknown as Model<never>;

        const res = await summarizeCompaction(
            basePrep({ messagesToSummarize: [], turnPrefixMessages: [] }),
            {} as Models,
            model,
            undefined,
            undefined,
            harnessContext,
            async () => {
                throw new Error("must not call requester");
            },
        );
        assert.equal(res.ok, false);
        if (res.ok) return;
        assert.equal(res.error.message, NO_MESSAGES_TO_SUMMARIZE);
    });

    it("runs rolling chunked summarization when history exceeds model chunk budget", async () => {
        const prompts: string[] = [];
        let call = 0;
        const requester: SummaryRequester = async (aiContext) => {
            call++;
            const first = aiContext.messages[0] as { content: Array<{ text: string }> };
            prompts.push(first.content[0]?.text ?? "");
            return fakeResponse(`summary-chunk-${call}`, 100, 30);
        };

        // Model window 15_000 → chunk budget = 9_000 tokens. Each message has
        // 8_000 CJK chars (~10_000 tokens), forcing 2 rolling chunks.
        const prep = basePrep({
            messagesToSummarize: [
                textMsg("user", "中".repeat(8_000)),
                textMsg("assistant", "答".repeat(8_000)),
            ],
        });
        const model = {
            id: "claude",
            reasoning: false,
            contextWindow: 15_000,
            maxTokens: 4_096,
        } as unknown as Model<never>;

        const res = await summarizeCompaction(
            prep,
            {} as Models,
            model,
            undefined,
            undefined,
            harnessContext,
            requester,
        );

        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(prompts.length, 2);
        assert.ok(prompts[1]?.includes("<previous-summary>\nsummary-chunk-1\n</previous-summary>"));
        assert.equal(res.value.summary, "summary-chunk-2");
        assert.equal(res.value.usage?.input, 200);
        assert.equal(res.value.usage?.output, 60);
    });

    it("runs split-turn history and turn-prefix summaries in parallel", async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const resolvers: Array<() => void> = [];
        const requester: SummaryRequester = async (aiContext) => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            const first = aiContext.messages[0] as { content: Array<{ text: string }> };
            const isPrefix = (first.content[0]?.text ?? "").includes(
                "PREFIX of an in-progress turn",
            );
            await new Promise<void>((resolve) => {
                resolvers.push(() => {
                    inFlight--;
                    resolve();
                });
                if (resolvers.length === 2) {
                    for (const r of resolvers) r();
                }
            });
            return fakeResponse(isPrefix ? "prefix-summary" : "history-summary", 50, 20);
        };

        const prep = basePrep({
            isSplitTurn: true,
            messagesToSummarize: [textMsg("user", "old turn")],
            turnPrefixMessages: [textMsg("user", "current turn start")],
        });
        const model = {
            id: "claude",
            reasoning: true,
            thinkingLevelMap: { off: null },
            contextWindow: 128_000,
            maxTokens: 8_192,
        } as unknown as Model<never>;

        const res = await summarizeCompaction(
            prep,
            {} as Models,
            model,
            undefined,
            undefined,
            harnessContext,
            requester,
        );

        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(
            maxInFlight,
            2,
            "history and turn-prefix summaries should execute in parallel",
        );
        assert.ok(res.value.summary.includes("history-summary"));
        assert.ok(res.value.summary.includes("Turn Context (split turn):"));
        assert.ok(res.value.summary.includes("prefix-summary"));
        assert.equal(res.value.usage?.totalTokens, 140);
    });

    it("passes reasoning='low' to adaptive-only models and includes upgraded prompt directives", async () => {
        let seenReasoning: unknown;
        let seenSystem = "";
        let seenPrompt = "";
        const requester: SummaryRequester = async (aiContext, options) => {
            seenReasoning = options.reasoning;
            seenSystem = aiContext.systemPrompt ?? "";
            const first = aiContext.messages[0] as { content: Array<{ text: string }> };
            seenPrompt = first.content[0]?.text ?? "";
            return fakeResponse("ok");
        };

        const model = {
            id: "custom-claude",
            reasoning: true,
            compat: { forceAdaptiveThinking: true },
            contextWindow: 128_000,
            maxTokens: 8_192,
        } as unknown as Model<never>;

        const res = await summarizeCompaction(
            basePrep(),
            {} as Models,
            model,
            undefined,
            undefined,
            harnessContext,
            requester,
        );

        assert.equal(res.ok, true);
        assert.equal(seenReasoning, "low");
        assert.match(seenSystem, /primary language of the conversation/i);
        assert.match(seenPrompt, /negative constraints/i);
        assert.match(seenPrompt, /omit any section/i);
    });

    it("keeps many large toolResults in a single request instead of over-splitting chunks", async () => {
        let calls = 0;
        const requester: SummaryRequester = async () => {
            calls++;
            return fakeResponse("single-shot-summary");
        };

        const msgs = Array.from({ length: 10 }, (_, i) =>
            toolResultMsg(`HEAD_${i}_${"x".repeat(50_000)}_TAIL_${i}`),
        );
        const model = {
            id: "claude",
            reasoning: false,
            contextWindow: 20_000,
            maxTokens: 4_096,
        } as unknown as Model<never>;

        const res = await summarizeCompaction(
            basePrep({ messagesToSummarize: msgs }),
            {} as Models,
            model,
            undefined,
            undefined,
            harnessContext,
            requester,
        );

        assert.equal(res.ok, true);
        assert.equal(calls, 1, "truncated toolResults should fit in 1 summarization request");
    });

    it("preserves cacheWrite1h and reasoning usage breakdowns across chunked summaries", async () => {
        let call = 0;
        const requester: SummaryRequester = async () => {
            call++;
            const response = fakeResponse(`chunk-${call}`, 100, 40);
            response.usage.cacheWrite1h = call === 1 ? 25 : 10;
            response.usage.reasoning = call === 1 ? 15 : 20;
            return response;
        };

        const prep = basePrep({
            messagesToSummarize: [
                textMsg("user", "中".repeat(8_000)),
                textMsg("assistant", "答".repeat(8_000)),
            ],
        });
        const model = {
            id: "claude",
            reasoning: false,
            contextWindow: 15_000,
            maxTokens: 4_096,
        } as unknown as Model<never>;

        const res = await summarizeCompaction(
            prep,
            {} as Models,
            model,
            undefined,
            undefined,
            harnessContext,
            requester,
        );
        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(res.value.usage?.cacheWrite1h, 35);
        assert.equal(res.value.usage?.reasoning, 35);
    });

    it("wraps summary requests in a pi.harness.model_request telemetry span and forwards telemetry", async () => {
        const telemetry = new InMemoryTelemetryContext();
        const ctx = withTelemetryContext(telemetry, harnessContext);
        let sawTelemetry = false;
        const requester: SummaryRequester = async (_aiContext, options) => {
            sawTelemetry = options.telemetry !== undefined;
            return fakeResponse("traced-summary");
        };
        const model = {
            id: "claude",
            reasoning: false,
            contextWindow: 128_000,
            maxTokens: 4_096,
        } as unknown as Model<never>;

        const res = await summarizeCompaction(
            basePrep(),
            {} as Models,
            model,
            undefined,
            undefined,
            ctx,
            requester,
        );

        assert.equal(res.ok, true);
        assert.equal(sawTelemetry, true);
        assert.ok(
            telemetry.getSpans().some((s) => s.name === "pi.harness.model_request"),
            "expected a pi.harness.model_request telemetry span",
        );
    });
});
