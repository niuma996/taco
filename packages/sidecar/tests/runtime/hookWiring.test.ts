/**
 * hookWiring: the wrapHook / withHookTimeout guard and the skill reinjector's
 * live getSkills() wiring.
 */

import { strict as assert } from "node:assert";
import { describe, it, mock } from "node:test";
import { createModels } from "@earendil-works/pi-ai/compat";
import { makeBotGroupSessionId } from "../../src/bots/botGroupPaths.ts";
import { BOT_GROUP_COMPACTION_INSTRUCTIONS } from "../../src/bots/botGroupPromptFormat.ts";
import { PinOnceConsumer } from "../../src/runtime/compaction/pinOnceConsumer.ts";
import {
    HOOK_TIMEOUT_MS,
    wireHarnessHooks,
    wrapHook,
} from "../../src/runtime/harness/hookWiring.ts";
import { buildSessionHookOptions } from "../../src/runtime/harness/sessionHookOptions.ts";
import type {
    AgentHarness,
    AgentLane,
    AgentMessage,
    CompactionPreparation,
    Session,
    Skill,
} from "../../src/runtime/pi/types.ts";

describe("wrapHook", () => {
    it("passes through a normal hook result", async () => {
        const wrapped = wrapHook((e: number) => e * 2, "double");
        assert.equal(await wrapped(21), 42);
    });

    it("degrades a sync-throwing hook to undefined", async () => {
        const wrapped = wrapHook(() => {
            throw new Error("sync boom");
        }, "thrower");
        assert.equal(await wrapped("x"), undefined);
    });

    it("degrades a rejecting hook to undefined", async () => {
        const wrapped = wrapHook(async () => {
            throw new Error("async boom");
        }, "rejector");
        assert.equal(await wrapped("x"), undefined);
    });

    it("times out a hung hook to undefined instead of blocking forever", async () => {
        // Mock setTimeout so the 2s deadline fires on a synthetic tick —
        // eliminates the wall-clock sensitivity that made this case
        // intermittently fail under full-suite event-loop pressure.
        mock.timers.enable({ apis: ["setTimeout"] });
        try {
            const wrapped = wrapHook(() => new Promise<never>(() => {}), "hanger");
            const hung = wrapped("x");
            mock.timers.tick(HOOK_TIMEOUT_MS);
            assert.equal(await hung, undefined);
        } finally {
            mock.timers.reset();
        }
    });

    it("uses the onFailure fallback so tool_call can fail closed", async () => {
        // tool_call treats `undefined` as "allow", so a gatekeeper hook that
        // throws or hangs must fall back to blocking rather than permitting.
        mock.timers.enable({ apis: ["setTimeout"] });
        try {
            const failClosed = (): { block: true; reason: string } => ({
                block: true,
                reason: "failed closed",
            });

            const thrower = wrapHook(
                () => {
                    throw new Error("gatekeeper exploded");
                },
                "tool_call",
                failClosed,
            );
            assert.deepEqual(await thrower("rm -rf /"), { block: true, reason: "failed closed" });

            const hanger = wrapHook(() => new Promise<never>(() => {}), "tool_call", failClosed);
            const hung = hanger("rm -rf /");
            mock.timers.tick(HOOK_TIMEOUT_MS);
            assert.deepEqual(await hung, { block: true, reason: "failed closed" });
        } finally {
            mock.timers.reset();
        }
    });
});

type TransformHandler = (event: {
    messages: AgentMessage[];
}) => Promise<{ messages?: AgentMessage[] } | undefined>;

/**
 * Minimal harness: records every `transform_context` handler it receives,
 * returns no-op disposers for everything else. Lets us drive the
 * skill-reinjector hook chain end-to-end without pi or the rest of the
 * AgentHarness surface.
 */
function makeHarness(): {
    harness: AgentHarness<never>;
    contextHandlers: TransformHandler[];
} {
    const contextHandlers: TransformHandler[] = [];
    const harness = {
        hooks: {
            on(type: string, handler: (event: unknown) => unknown) {
                if (type === "transform_context") {
                    contextHandlers.push(handler as TransformHandler);
                }
                return () => {};
            },
        },
        events: {
            on(_type: string, _handler: (event: unknown) => unknown) {
                return () => {};
            },
        },
    };
    return {
        harness: harness as unknown as AgentHarness<never>,
        contextHandlers,
    };
}

const minimalLane = {} as AgentLane;

const skillV1: Skill = {
    name: "echo",
    description: "v1",
    content: "echo v1 body",
    filePath: "/x/echo-v1.md",
};
const skillV2: Skill = {
    name: "echo",
    description: "v2",
    content: "echo v2 body — replaced after reload",
    filePath: "/x/echo-v2.md",
};

function bodyTexts(result: { messages?: AgentMessage[] } | undefined): string {
    const msgs = result?.messages ?? [];
    let s = "";
    for (const m of msgs) {
        const c = (m as { content?: unknown }).content;
        if (typeof c === "string") s += `${c}\n`;
        else if (Array.isArray(c)) {
            s += c.map((part) => (part.type === "text" ? part.text : "")).join("\n");
        }
    }
    return s;
}

async function fireAll(handlers: TransformHandler[]): Promise<string> {
    let combined = "";
    for (const handler of handlers) {
        const result = await handler({ messages: [] });
        combined += bodyTexts(result);
    }
    return combined;
}

describe("hookWiring — skill reinjector reads getSkills live", () => {
    it("a hot-reload of skills replaces the body the reinjector restores", async () => {
        let current: readonly Skill[] = [skillV1];
        const { harness, contextHandlers } = makeHarness();

        const { skillReinjector } = await wireHarnessHooks(harness, minimalLane, {
            cwd: "/tmp/ws",
            getSkills: () => current,
            getThinkingLevel: () => "off",
            models: createModels(),
        });

        assert.ok(
            skillReinjector,
            "wireHarnessHooks must return a skillReinjector handle when getSkills is supplied",
        );
        skillReinjector.markInvoked("echo");

        const before = await fireAll(contextHandlers);
        assert.ok(
            before.includes("echo v1 body"),
            `with v1 in the store, the reinjector must splice the v1 body, got: ${JSON.stringify(before)}`,
        );

        // Hot-reload — the workspace swaps its skills array. `getSkills` is
        // a thunk, so the next hook invocation re-reads the live list.
        current = [skillV2];

        const after = await fireAll(contextHandlers);
        assert.ok(
            after.includes("echo v2 body"),
            `after the swap, the reinjector must splice the v2 body, got: ${JSON.stringify(after)}`,
        );
        assert.ok(
            !after.includes("echo v1 body"),
            "stale v1 body must not appear after the store swapped lists",
        );
    });
});

describe("hookWiring — shared configuration sources", () => {
    it("reads injected instruction roots and reloads their content on the next context build", async () => {
        const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const { resolveWorkspaceConfigSources } = await import(
            "../../src/config/workspaceConfigSources.ts"
        );
        const root = mkdtempSync(join(tmpdir(), "taco-hook-sources-"));
        const { harness, contextHandlers } = makeHarness();
        try {
            writeFileSync(join(root, "CLAUDE.md"), "Injected hook instructions");
            const configSources = resolveWorkspaceConfigSources(root);
            await wireHarnessHooks(harness, minimalLane, {
                cwd: join(root, "execution"),
                configSources,
                getThinkingLevel: () => "off",
                models: createModels(),
            });
            assert.ok((await fireAll(contextHandlers)).includes("Injected hook instructions"));
            writeFileSync(join(root, "CLAUDE.md"), "Refreshed hook instructions");
            assert.ok((await fireAll(contextHandlers)).includes("Refreshed hook instructions"));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("skips <instructions> context injection only when instructionsInSystemPrompt is true", async () => {
        const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const root = mkdtempSync(join(tmpdir(), "taco-hook-subagent-"));
        try {
            writeFileSync(join(root, "CLAUDE.md"), "Parent claude instructions");
            writeFileSync(join(root, "DESIGN.md"), "Parent design instructions");
            const instructionsConfig = {
                enabled: true,
                files: { claudeMd: true, designMd: true },
            };

            const bakedSubagent = makeHarness();
            await wireHarnessHooks(bakedSubagent.harness, minimalLane, {
                cwd: root,
                sessionKind: "subagent",
                instructionsInSystemPrompt: true,
                getInstructionsConfig: () => instructionsConfig,
                getThinkingLevel: () => "off",
                models: createModels(),
            });
            const bakedOutput = await fireAll(bakedSubagent.contextHandlers);
            assert.ok(
                !bakedOutput.includes("<instructions"),
                `baked subagent must not inject <instructions> via context hook, got: ${JSON.stringify(bakedOutput)}`,
            );

            const directSubagent = makeHarness();
            await wireHarnessHooks(directSubagent.harness, minimalLane, {
                cwd: root,
                sessionKind: "subagent",
                getInstructionsConfig: () => instructionsConfig,
                getThinkingLevel: () => "off",
                models: createModels(),
            });
            const directOutput = await fireAll(directSubagent.contextHandlers);
            assert.ok(directOutput.includes("Parent claude instructions"));
            assert.ok(directOutput.includes("Parent design instructions"));

            const main = makeHarness();
            await wireHarnessHooks(main.harness, minimalLane, {
                cwd: root,
                sessionKind: "main",
                getInstructionsConfig: () => instructionsConfig,
                getThinkingLevel: () => "off",
                models: createModels(),
            });
            const mainOutput = await fireAll(main.contextHandlers);
            assert.ok(mainOutput.includes("Parent claude instructions"));
            assert.ok(mainOutput.includes("Parent design instructions"));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("injects <im_reply_guidance> only when getImReplyGuidance returns a mode", async () => {
        const imCase = makeHarness();
        await wireHarnessHooks(imCase.harness, minimalLane, {
            cwd: "/tmp/ws",
            sessionKind: "main",
            instructionsInSystemPrompt: true,
            getImReplyGuidance: () => ({
                mode: "im",
                hasAgent: true,
                hasPublishArtifact: true,
            }),
            getThinkingLevel: () => "off",
            models: createModels(),
        });
        const imOut = await fireAll(imCase.contextHandlers);
        assert.match(imOut, /<im_reply_guidance>/);
        assert.match(imOut, /prefer `background: true`/);
        assert.match(imOut, /Format replies for mobile reading/);
        assert.match(imOut, /publishArtifact/);

        const bridgeCase = makeHarness();
        await wireHarnessHooks(bridgeCase.harness, minimalLane, {
            cwd: "/tmp/ws",
            sessionKind: "main",
            instructionsInSystemPrompt: true,
            getImReplyGuidance: () => ({
                mode: "im-bridge",
                hasAgent: true,
                hasPublishArtifact: false,
            }),
            getThinkingLevel: () => "off",
            models: createModels(),
        });
        const bridgeOut = await fireAll(bridgeCase.contextHandlers);
        assert.match(bridgeOut, /<im_reply_guidance>/);
        assert.ok(!bridgeOut.includes("prefer `background: true`"));
        assert.match(bridgeOut, /Format replies for mobile reading/);

        const desktopCase = makeHarness();
        await wireHarnessHooks(desktopCase.harness, minimalLane, {
            cwd: "/tmp/ws",
            sessionKind: "main",
            instructionsInSystemPrompt: true,
            getImReplyGuidance: () => undefined,
            getThinkingLevel: () => "off",
            models: createModels(),
        });
        const desktopOut = await fireAll(desktopCase.contextHandlers);
        assert.ok(!desktopOut.includes("<im_reply_guidance>"));
    });

    it("sets defaultCompactionInstructions only for bot group sessions and forwards it through before_compaction", async () => {
        const baseArgs = (sessionId: string) => ({
            cwd: "/tmp/ws",
            session: { metadata: { id: sessionId } } as Session,
            lane: { name: "main" } as AgentLane,
            models: createModels(),
            sessionKind: "main" as const,
            attachmentsDir: "/tmp/ws/attachments",
            toolState: { read: async () => ({ activeNames: [] }) } as never,
            hasSubagentBudget: false,
            pinOnceConsumer: new PinOnceConsumer([]),
            accessors: {
                getThinkingLevel: () => "off" as const,
                getExplicitUiLocale: () => undefined,
                getInstructionsConfig: () => undefined,
                getSubagentBudget: () => undefined,
                getTaskStore: () => ({}) as never,
                getPlanState: () => ({ active: false }) as never,
                getCheckpoints: () => undefined,
            },
        });

        const groupOpts = buildSessionHookOptions(baseArgs(makeBotGroupSessionId()));
        assert.equal(groupOpts.defaultCompactionInstructions, BOT_GROUP_COMPACTION_INSTRUCTIONS);

        const dmOpts = buildSessionHookOptions(baseArgs("dm-regular-1"));
        assert.equal(dmOpts.defaultCompactionInstructions, undefined);

        const beforeCompactHandlers: Array<(event: unknown) => Promise<unknown>> = [];
        const harness = {
            hooks: {
                on(type: string, handler: (event: unknown) => Promise<unknown>) {
                    if (type === "before_compaction") beforeCompactHandlers.push(handler);
                    return () => {};
                },
            },
            events: { on: () => () => {} },
            getRetryPolicy: async () => ({}),
        } as unknown as AgentHarness<never>;

        let capturedPrompt = "";
        const stubModels = {
            completeSimple: async (
                _model: unknown,
                aiContext: { messages: Array<{ content?: unknown }> },
            ) => {
                capturedPrompt = JSON.stringify(aiContext.messages);
                throw new Error("stop-after-capture");
            },
        } as unknown as ReturnType<typeof createModels>;

        await wireHarnessHooks(
            harness,
            {
                getModel: async () => ({
                    id: "m",
                    api: "anthropic-messages",
                    contextWindow: 100_000,
                    maxTokens: 4096,
                }),
            } as unknown as AgentLane,
            {
                cwd: "/tmp/ws",
                sessionKind: "main",
                getThinkingLevel: () => "off",
                models: stubModels,
                defaultCompactionInstructions: BOT_GROUP_COMPACTION_INSTRUCTIONS,
            },
        );

        assert.equal(beforeCompactHandlers.length, 1);
        const preparation: CompactionPreparation = {
            messagesToSummarize: [
                { role: "user", content: [{ type: "text", text: "hello group" }], timestamp: 1 },
            ],
            turnPrefixMessages: [],
            retainedTail: [],
            isSplitTurn: false,
            tokensBefore: 1000,
            settings: {
                enabled: true,
                reserveTokens: 4096,
                keepRecentTokens: 100,
                tokenEstimator: "cjk-aware",
            },
            fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        };
        await beforeCompactHandlers[0]?.({
            reason: "manual",
            preparation,
            customInstructions: "caller focus",
        });
        assert.ok(capturedPrompt.includes("This is a multi-participant bot group session."));
        assert.ok(capturedPrompt.includes("caller focus"));
        assert.ok(
            capturedPrompt.indexOf("This is a multi-participant bot group session.") <
                capturedPrompt.indexOf("caller focus"),
        );
    });
});
