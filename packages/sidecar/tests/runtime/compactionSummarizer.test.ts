import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import {
    addUsage,
    estimateCjkAwareStringTokens,
    MAX_TOOL_RESULT_CHARS_FOR_SUMMARY,
    resolveSummaryReasoning,
    type SummaryRequester,
    splitMessagesIntoChunks,
    summarizeCompaction,
    truncateOversizedToolResults,
} from "../../src/runtime/compaction/compactionSummarizer.ts";
import type {
    AgentMessage,
    CompactionPreparation,
    Model,
    Models,
} from "../../src/runtime/pi/types.ts";
import {
    convertToLlm,
    InMemoryTelemetryContext,
    serializeConversation,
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

describe("truncateOversizedToolResults", () => {
    it("head+tail truncates oversized toolResult within 2000 chars so serializeConversation preserves both ends", () => {
        const bigTool = toolResultMsg(`HEAD_${"a".repeat(20_000)}_TAIL`);
        const bigUser = textMsg("user", "u".repeat(20_000));
        const out = truncateOversizedToolResults([bigUser, bigTool]);

        const userText = (out[0] as { content: Array<{ text: string }> }).content[0]?.text ?? "";
        const toolText = (out[1] as { content: Array<{ text: string }> }).content[0]?.text ?? "";

        assert.equal(userText.length, 20_000, "non-toolResult messages must not be truncated");
        assert.ok(
            toolText.length <= MAX_TOOL_RESULT_CHARS_FOR_SUMMARY,
            `expected <= ${MAX_TOOL_RESULT_CHARS_FOR_SUMMARY} chars, got ${toolText.length}`,
        );
        assert.ok(toolText.startsWith("HEAD_"));
        assert.ok(toolText.endsWith("_TAIL"));
        assert.match(toolText, /truncated \d+ chars/);

        // Verify serializeConversation does not re-slice and drop the tail.
        const serialized = serializeConversation(convertToLlm([out[1] as AgentMessage]));
        assert.ok(serialized.includes("HEAD_"));
        assert.ok(serialized.includes("_TAIL"));
    });
});

describe("CJK-aware token estimation and chunking", () => {
    it("weights CJK characters much higher than ASCII", () => {
        const ascii = estimateCjkAwareStringTokens("a".repeat(100));
        const cjk = estimateCjkAwareStringTokens("中".repeat(100));
        assert.equal(ascii, 25);
        assert.equal(cjk, 125);
    });

    it("splits oversized message lists into chunks within budget", () => {
        const msgs = [
            textMsg("user", "中".repeat(500)),
            textMsg("assistant", "中".repeat(500)),
            textMsg("user", "中".repeat(500)),
        ];
        const chunks = splitMessagesIntoChunks(msgs, 700);
        assert.equal(chunks.length, 3);
    });

    it("counts non-content messages like branchSummary and bashExecution in chunk budgeting", () => {
        const branchSummary = {
            role: "branchSummary",
            summary: "中".repeat(500),
            fromId: "e1",
            timestamp: 1,
        } as unknown as AgentMessage;
        const bashExec = {
            role: "bashExecution",
            command: "echo hi",
            output: "中".repeat(500),
            exitCode: 0,
            cancelled: false,
            truncated: false,
            timestamp: 2,
        } as unknown as AgentMessage;
        const chunks = splitMessagesIntoChunks([branchSummary, bashExec], 700);
        assert.equal(chunks.length, 2, "non-content messages must not be counted as 0 tokens");
    });
});

describe("addUsage", () => {
    it("preserves cacheWrite1h and reasoning breakdowns when aggregating usage", () => {
        const left: Usage = {
            ...fakeUsage(100, 40),
            cacheWrite1h: 25,
            reasoning: 15,
        };
        const right: Usage = {
            ...fakeUsage(80, 30),
            cacheWrite1h: 10,
            reasoning: 20,
        };
        const merged = addUsage(left, right);
        assert.equal(merged.cacheWrite1h, 35);
        assert.equal(merged.reasoning, 35);
        assert.equal(merged.totalTokens, 250);
    });
});

describe("resolveSummaryReasoning", () => {
    it("omits reasoning for non-reasoning and standard disable-capable reasoning models", () => {
        assert.equal(resolveSummaryReasoning({ reasoning: false } as Model<never>), undefined);
        assert.equal(resolveSummaryReasoning({ reasoning: true } as Model<never>), undefined);
    });

    it("caps reasoning to low for adaptive-only or supportsThinkingOff=false models", () => {
        assert.equal(
            resolveSummaryReasoning({
                reasoning: true,
                thinkingLevelMap: { off: null },
            } as unknown as Model<never>),
            "low",
        );
        assert.equal(
            resolveSummaryReasoning({
                reasoning: true,
                compat: { forceAdaptiveThinking: true },
            } as unknown as Model<never>),
            "low",
        );
    });
});

describe("summarizeCompaction", () => {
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

        // 10 huge ASCII toolResults (50k chars each raw): after 2k-char truncation
        // each serializes to ~500 tokens (~5k total), comfortably inside the 12k
        // chunk budget of a 20k window → must stay 1 single LLM call.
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
