/**
 * Behaviour the three native runners share but none of them locks on its own:
 * how a progress callback failure is handled, and how a transcript write
 * failure is remembered.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asSessionId } from "@taco-ai/protocol";
import type { SubagentProgressSink } from "../../src/agents/types.ts";
import type { Logger } from "../../src/lib/logger.ts";
import type { AgentMessage } from "../../src/runtime/pi/types.ts";
import { createNativeSubagentRunContext } from "../../src/runtime/subagent/nativeRunContext.ts";
import { subagentStartedResult } from "../../src/runtime/subagent/subagentProgress.ts";

const subSessionId = asSessionId("native-child");

/** Collects warnings instead of writing them to stderr. */
function recordingLogger(): { log: Logger; warnings: string[] } {
    const warnings: string[] = [];
    const log: Logger = {
        error: () => {},
        warn: (msg: string) => {
            warnings.push(msg);
        },
        info: () => {},
        debug: () => {},
        child: () => log,
    };
    return { log, warnings };
}

function startedPayload() {
    return subagentStartedResult({
        subSessionId,
        agentType: "native",
        resumability: "not_resumable",
    });
}

describe("createNativeSubagentRunContext", () => {
    it("lets a progress callback failure propagate when no warn label is given", () => {
        const { log } = recordingLogger();
        const context = createNativeSubagentRunContext({
            subSessionId,
            agentType: "native",
            signal: new AbortController().signal,
            onUpdate: (() => {
                throw new Error("listener failed");
            }) as SubagentProgressSink,
            appendMessages: async () => {},
            log,
            persistWarnLabel: "failed to persist native transcript",
        });
        assert.throws(() => context.publish(startedPayload()), /listener failed/);
    });

    it("swallows a progress callback failure when a warn label is given", () => {
        const { log, warnings } = recordingLogger();
        const context = createNativeSubagentRunContext({
            subSessionId,
            agentType: "native",
            signal: new AbortController().signal,
            onUpdate: (() => {
                throw new Error("listener failed");
            }) as SubagentProgressSink,
            appendMessages: async () => {},
            log,
            publishWarnLabel: "native progress callback failed",
            persistWarnLabel: "failed to persist native transcript",
        });
        assert.doesNotThrow(() => context.publish(startedPayload()));
        assert.equal(warnings.length, 1);
    });

    it("keeps the first write error when capture is enabled", async () => {
        const { log } = recordingLogger();
        let calls = 0;
        const context = createNativeSubagentRunContext({
            subSessionId,
            agentType: "native",
            signal: new AbortController().signal,
            appendMessages: async () => {
                calls++;
                throw new Error(calls === 1 ? "first failure" : "second failure");
            },
            log,
            persistWarnLabel: "failed to persist native transcript",
            captureWriteError: true,
        });
        context.persist([{ role: "user", content: "first", timestamp: Date.now() }]);
        context.persist([{ role: "user", content: "second", timestamp: Date.now() }]);
        await context.flushWrites();
        assert.equal(context.writeError(), "first failure");
    });

    it("exposes no write error when capture is disabled", async () => {
        const { log } = recordingLogger();
        const context = createNativeSubagentRunContext({
            subSessionId,
            agentType: "native",
            signal: new AbortController().signal,
            appendMessages: async () => {
                throw new Error("first failure");
            },
            log,
            persistWarnLabel: "failed to persist native transcript",
        });
        const messages: AgentMessage[] = [
            { role: "user", content: "hello", timestamp: Date.now() },
        ];
        context.persist(messages);
        await context.flushWrites();
        assert.equal(context.writeError(), undefined);
    });
});
