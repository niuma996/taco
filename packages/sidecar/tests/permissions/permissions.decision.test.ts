import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { CommandPermissionConfig } from "@taco-ai/protocol";
import { saveGlobalConfig } from "../../src/config/config.ts";
import {
    type CommandDecisionInput,
    createCommandDecisionReviewer,
    evaluateClassifierVerdict,
    parseCommandDecisionResponse,
} from "../../src/permissions/commandDecisionReviewer.ts";
import { PermissionBroker } from "../../src/permissions/permissionBroker.ts";
import type {
    Api,
    ClassifierApi,
    ClassifierModel,
    ClassifierResult,
    Model,
    MutableModels,
} from "../../src/runtime/pi/types.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

function fakeModel(provider: string, id: string, contextWindow = 128_000): Model<Api> {
    return {
        provider,
        id,
        name: id,
        api: "openai-responses",
        baseUrl: "https://example.test",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens: 4096,
    } as Model<Api>;
}

function fakeClassifierModel(
    provider: string,
    id: string,
    contextWindow = 64_000,
): ClassifierModel<ClassifierApi> {
    return {
        type: "classifier",
        provider,
        id,
        name: id,
        api: "typesafe-system-one",
        baseUrl: "https://api.typesafe.ai/v1",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
    } as ClassifierModel<ClassifierApi>;
}

function fakeClassifierResult(overrides: Partial<ClassifierResult> = {}): ClassifierResult {
    return {
        api: "typesafe-system-one",
        provider: "typesafe",
        model: "jev-latest",
        stopReason: "stop",
        timestamp: Date.now(),
        answers: {
            action: {
                type: "choice",
                choice: "allow",
                probabilities: { allow: 0.96, ask: 0.04 },
                confidence: 0.96,
            },
            destructive_or_escape: { type: "bool", probability: 0.03 },
            risk_level: { type: "score", score: 1.5, confidence: 0.92 },
        },
        ...overrides,
    };
}

function fakeAssistantText(text: string, stopReason: "stop" | "error" | "aborted" = "stop") {
    return {
        role: "assistant" as const,
        content: [{ type: "text" as const, text }],
        api: "openai-responses" as const,
        provider: "test",
        model: "test",
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        timestamp: Date.now(),
    };
}

describe("commandDecisionReviewer", () => {
    useTempTacoHome("decision-reviewer");

    describe("parseCommandDecisionResponse", () => {
        it("parses valid plain and fenced JSON verdicts", () => {
            assert.deepEqual(
                parseCommandDecisionResponse('{"decision":"allow","reason":"cleans dist only"}'),
                { decision: "allow", reason: "cleans dist only" },
            );
            assert.deepEqual(
                parseCommandDecisionResponse(
                    '```json\n{"decision":"ask","reason":"pushes to remote"}\n```',
                ),
                { decision: "ask", reason: "pushes to remote" },
            );
        });

        it("fails closed on malformed, missing-reason, or unknown decisions", () => {
            for (const raw of [
                "",
                "yes, allow it",
                '{"decision":"deny","reason":"nope"}',
                '{"decision":"allow","reason":"   "}',
                '{"decision":"allow"}',
                "{bad json",
            ]) {
                assert.equal(parseCommandDecisionResponse(raw), undefined, raw);
            }
        });
    });

    describe("evaluateClassifierVerdict", () => {
        it("allows only when choice, confidence, destructive probability, and risk score all pass", () => {
            assert.equal(evaluateClassifierVerdict(fakeClassifierResult())?.decision, "allow");

            assert.equal(
                evaluateClassifierVerdict(
                    fakeClassifierResult({
                        answers: {
                            action: {
                                type: "choice",
                                choice: "allow",
                                probabilities: { allow: 0.7, ask: 0.3 },
                                confidence: 0.7,
                            },
                            destructive_or_escape: { type: "bool", probability: 0.03 },
                            risk_level: { type: "score", score: 1.5, confidence: 0.9 },
                        },
                    }),
                )?.decision,
                "ask",
            );
            assert.equal(
                evaluateClassifierVerdict(
                    fakeClassifierResult({
                        answers: {
                            action: {
                                type: "choice",
                                choice: "allow",
                                probabilities: { allow: 0.95, ask: 0.05 },
                                confidence: 0.95,
                            },
                            destructive_or_escape: { type: "bool", probability: 0.4 },
                            risk_level: { type: "score", score: 1.5, confidence: 0.9 },
                        },
                    }),
                )?.decision,
                "ask",
            );
            assert.equal(
                evaluateClassifierVerdict(
                    fakeClassifierResult({
                        answers: {
                            action: {
                                type: "choice",
                                choice: "allow",
                                probabilities: { allow: 0.95, ask: 0.05 },
                                confidence: 0.95,
                            },
                            destructive_or_escape: { type: "bool", probability: 0.02 },
                            risk_level: { type: "score", score: 3.5, confidence: 0.9 },
                        },
                    }),
                )?.decision,
                "ask",
            );
            assert.equal(
                evaluateClassifierVerdict(fakeClassifierResult({ answers: {} })),
                undefined,
            );
        });
    });

    describe("createCommandDecisionReviewer", () => {
        const jev = fakeClassifierModel("typesafe", "jev-latest");
        const lite = fakeModel("lite", "aux-mini");
        const session = fakeModel("session", "chat-pro");
        const fallbackDefault = fakeModel("default", "base-std");

        function makeModels(
            handler: (model: Model<Api>, context: unknown, options: unknown) => Promise<unknown>,
            catalog: Model<Api>[] = [lite, session, fallbackDefault],
            classifierCatalog: ClassifierModel<ClassifierApi>[] = [jev],
            classifyHandler: (
                model: ClassifierModel<ClassifierApi>,
                context: unknown,
                options: unknown,
            ) => Promise<ClassifierResult> = async () => fakeClassifierResult(),
        ): MutableModels {
            return {
                getModels: () => catalog,
                getModel: (provider: string, id: string) =>
                    catalog.find((m) => m.provider === provider && m.id === id),
                getModelsOfType: (type: string, provider?: string) =>
                    type === "classifier"
                        ? classifierCatalog.filter((m) => !provider || m.provider === provider)
                        : [],
                getModelOfType: (type: string, provider: string, id: string) =>
                    type === "classifier"
                        ? classifierCatalog.find((m) => m.provider === provider && m.id === id)
                        : undefined,
                completeSimple: handler,
                classify: classifyHandler,
            } as unknown as MutableModels;
        }

        const baseInput = {
            command: "rm -rf ./dist",
            cwd: "/workspace/demo",
            allowedRoots: ["/workspace/demo", "/workspace/shared"],
            language: "bash" as const,
            evaluation: {
                behavior: "ask" as const,
                risk: "destructive" as const,
                reason: "may recursively force-remove files",
                triggeringCommand: "rm -rf ./dist",
            },
            config: {
                mode: "auto" as const,
                allow: ["pnpm *"],
                deny: ["git push *"],
                decisionModel: undefined as string | undefined,
            },
            isImChannel: false,
            sessionId: "s-1",
        };

        it("uses liteModel -> sessionModel -> defaultModel when decisionModel is unset or non-classifier", async () => {
            saveGlobalConfig({ liteModel: "lite/aux-mini" });
            const calls: string[] = [];
            let capturedPayload = "";
            const reviewer = createCommandDecisionReviewer({
                models: makeModels(async (model, context) => {
                    calls.push(`${model.provider}/${model.id}`);
                    capturedPayload =
                        (context as { messages: Array<{ content: string }> }).messages[0]
                            ?.content ?? "";
                    if (model.provider === "lite") {
                        return fakeAssistantText('{"decision":"allow","reason":"safe dist clean"}');
                    }
                    throw new Error("should not reach fallback");
                }),
                resolveSessionModel: async () => session,
                getDefaultModel: () => fallbackDefault,
            });

            // Non-classifier chat refs are ignored for decisionModel; falls directly to liteModel.
            const res = await reviewer({
                ...baseInput,
                evaluation: { ...baseInput.evaluation, source: "mode", matchedList: "deny" },
                sessionApprovedCommands: ["echo previous"],
                sandbox: { active: true, backend: "seatbelt", network: "deny" },
                config: { ...baseInput.config, decisionModel: "session/chat-pro" },
            });
            assert.deepEqual(calls, ["lite/aux-mini"]);
            assert.deepEqual(res, {
                decision: "allow",
                reason: "safe dist clean",
                model: "lite/aux-mini",
            });
            assert.ok(capturedPayload.includes("<untrusted_command_request>"));
            assert.ok(capturedPayload.includes("</untrusted_command_request>"));
            assert.ok(capturedPayload.includes('"tempDir"'));
            assert.ok(capturedPayload.includes('"sandbox"'));
            assert.ok(capturedPayload.includes('"active": true'));
            assert.ok(capturedPayload.includes('"backend": "seatbelt"'));
            assert.ok(capturedPayload.includes('"network": "deny"'));
            assert.ok(capturedPayload.includes('"source": "mode"'));
            assert.ok(capturedPayload.includes('"matchedList": "deny"'));
            assert.ok(capturedPayload.includes('"recentSessionApproved"'));
            assert.ok(capturedPayload.includes("echo previous"));
            assert.ok(capturedPayload.includes("rm -rf ./dist"));
            assert.ok(capturedPayload.includes("/workspace/shared"));
            assert.ok(capturedPayload.includes("pnpm *"));
            assert.ok(capturedPayload.includes("git push *"));
        });

        it("expands maxTokens when a reasoning model cannot disable thinking", async () => {
            saveGlobalConfig({});
            const seenMaxTokens: number[] = [];
            const noThinkReviewer = createCommandDecisionReviewer({
                models: makeModels(
                    async (_model, _context, options) => {
                        seenMaxTokens.push((options as { maxTokens: number }).maxTokens);
                        return fakeAssistantText('{"decision":"allow","reason":"ok"}');
                    },
                    [fallbackDefault],
                ),
                getDefaultModel: () => fallbackDefault,
            });
            await noThinkReviewer(baseInput);

            const alwaysThinkModel = {
                ...fakeModel("reasoning", "think-only"),
                reasoning: true,
                thinkingLevelMap: { off: null },
            } as Model<Api>;
            const thinkReviewer = createCommandDecisionReviewer({
                models: makeModels(
                    async (_model, _context, options) => {
                        seenMaxTokens.push((options as { maxTokens: number }).maxTokens);
                        return fakeAssistantText('{"decision":"allow","reason":"ok"}');
                    },
                    [alwaysThinkModel],
                ),
                getDefaultModel: () => alwaysThinkModel,
            });
            await thinkReviewer(baseInput);

            assert.deepEqual(seenMaxTokens, [256, 1024]);
        });

        it("falls back through liteModel, sessionModel, and defaultModel when earlier tiers fail", async () => {
            saveGlobalConfig({ liteModel: "lite/aux-mini" });
            const calls: string[] = [];
            const reviewer = createCommandDecisionReviewer({
                models: makeModels(async (model) => {
                    calls.push(`${model.provider}/${model.id}`);
                    if (model.provider === "lite") return fakeAssistantText("", "error");
                    return fakeAssistantText('{"decision":"ask","reason":"needs confirmation"}');
                }),
                resolveSessionModel: async () => session,
                getDefaultModel: () => fallbackDefault,
            });

            const res = await reviewer(baseInput);
            assert.deepEqual(calls, ["lite/aux-mini", "session/chat-pro"]);
            assert.deepEqual(res, {
                decision: "ask",
                reason: "needs confirmation",
                model: "session/chat-pro",
            });

            // When sessionModel is unavailable, falls back to defaultModel.
            saveGlobalConfig({ liteModel: null });
            const calls2: string[] = [];
            const reviewer2 = createCommandDecisionReviewer({
                models: makeModels(async (model) => {
                    calls2.push(`${model.provider}/${model.id}`);
                    return fakeAssistantText('{"decision":"allow","reason":"default judged ok"}');
                }),
                resolveSessionModel: async () => undefined,
                getDefaultModel: () => fallbackDefault,
            });
            const res2 = await reviewer2(baseInput);
            assert.deepEqual(calls2, ["default/base-std"]);
            assert.equal(res2?.model, "default/base-std");

            // When sessionModel IS attached but errors, still falls back to defaultModel.
            const calls3: string[] = [];
            const reviewer3 = createCommandDecisionReviewer({
                models: makeModels(async (model) => {
                    calls3.push(`${model.provider}/${model.id}`);
                    if (model.provider === "session") return fakeAssistantText("malformed");
                    return fakeAssistantText('{"decision":"allow","reason":"default recovered"}');
                }),
                resolveSessionModel: async () => session,
                getDefaultModel: () => fallbackDefault,
            });
            const res3 = await reviewer3(baseInput);
            assert.deepEqual(calls3, ["session/chat-pro", "default/base-std"]);
            assert.equal(res3?.model, "default/base-std");
        });

        it("fails closed on total failure, timeout, abort, or oversized commands", async () => {
            saveGlobalConfig({});
            const failing = createCommandDecisionReviewer({
                models: makeModels(async () => {
                    throw new Error("network down");
                }),
                getDefaultModel: () => fallbackDefault,
            });
            assert.equal(await failing(baseInput), undefined);

            const timedOut = createCommandDecisionReviewer({
                models: makeModels(
                    (_m, _c, opts) =>
                        new Promise((_resolve, reject) => {
                            const signal = (opts as { signal?: AbortSignal }).signal;
                            signal?.addEventListener("abort", () => reject(new Error("timed out")));
                        }),
                ),
                getDefaultModel: () => fallbackDefault,
                timeoutMs: 25,
            });
            assert.equal(await timedOut(baseInput), undefined);

            const ac = new AbortController();
            ac.abort();
            assert.equal(await timedOut({ ...baseInput, signal: ac.signal }), undefined);

            assert.equal(
                await failing({ ...baseInput, command: `echo ${"a".repeat(3005)}` }),
                undefined,
            );

            // Even if a provider ignores AbortSignal and resolves late, the hard timeout still fires.
            const ignoringTimeout = createCommandDecisionReviewer({
                models: makeModels(
                    () =>
                        new Promise((resolve) => {
                            setTimeout(
                                () =>
                                    resolve(
                                        fakeAssistantText('{"decision":"allow","reason":"late"}'),
                                    ),
                                150,
                            );
                        }),
                ),
                getDefaultModel: () => fallbackDefault,
                timeoutMs: 20,
            });
            assert.equal(await ignoringTimeout(baseInput), undefined);
        });

        it("uses native models.classify() for classifier decisionModel and falls back to liteModel only on error", async () => {
            saveGlobalConfig({ liteModel: "lite/aux-mini" });
            const chatCalls: string[] = [];
            const classifyCalls: string[] = [];

            // Authoritative allow from classifier skips completeSimple.
            const reviewerAllow = createCommandDecisionReviewer({
                models: makeModels(
                    async (m) => {
                        chatCalls.push(`${m.provider}/${m.id}`);
                        return fakeAssistantText('{"decision":"ask","reason":"unexpected"}');
                    },
                    [lite, session, fallbackDefault],
                    [jev],
                    async (m) => {
                        classifyCalls.push(`${m.provider}/${m.id}`);
                        return fakeClassifierResult();
                    },
                ),
                getDefaultModel: () => fallbackDefault,
            });
            const allowRes = await reviewerAllow({
                ...baseInput,
                config: { ...baseInput.config, decisionModel: "typesafe/jev-latest" },
            });
            assert.deepEqual(classifyCalls, ["typesafe/jev-latest"]);
            assert.equal(chatCalls.length, 0);
            assert.equal(allowRes?.decision, "allow");
            assert.equal(allowRes?.model, "typesafe/jev-latest");

            // Authoritative ask from classifier is respected and does NOT fall back to liteModel.
            const reviewerAsk = createCommandDecisionReviewer({
                models: makeModels(
                    async (m) => {
                        chatCalls.push(`${m.provider}/${m.id}`);
                        return fakeAssistantText('{"decision":"allow","reason":"should not run"}');
                    },
                    [lite, session, fallbackDefault],
                    [jev],
                    async () =>
                        fakeClassifierResult({
                            answers: {
                                action: {
                                    type: "choice",
                                    choice: "ask",
                                    probabilities: { allow: 0.1, ask: 0.9 },
                                    confidence: 0.9,
                                },
                                destructive_or_escape: { type: "bool", probability: 0.8 },
                                risk_level: { type: "score", score: 4, confidence: 0.9 },
                            },
                        }),
                ),
                getDefaultModel: () => fallbackDefault,
            });
            const askRes = await reviewerAsk({
                ...baseInput,
                config: { ...baseInput.config, decisionModel: "typesafe/jev-latest" },
            });
            assert.equal(askRes?.decision, "ask");
            assert.equal(chatCalls.length, 0);

            // Classifier failure (error/unconfigured) falls back to liteModel via completeSimple.
            const reviewerFallback = createCommandDecisionReviewer({
                models: makeModels(
                    async (m) => {
                        chatCalls.push(`${m.provider}/${m.id}`);
                        return fakeAssistantText(
                            '{"decision":"allow","reason":"lite fallback ok"}',
                        );
                    },
                    [lite, session, fallbackDefault],
                    [jev],
                    async () =>
                        fakeClassifierResult({
                            stopReason: "error",
                            errorMessage: "Missing API key for typesafe",
                            answers: {},
                        }),
                ),
                getDefaultModel: () => fallbackDefault,
            });
            const fallbackRes = await reviewerFallback({
                ...baseInput,
                config: { ...baseInput.config, decisionModel: "typesafe/jev-latest" },
            });
            assert.deepEqual(chatCalls, ["lite/aux-mini"]);
            assert.deepEqual(fallbackRes, {
                decision: "allow",
                reason: "lite fallback ok",
                model: "lite/aux-mini",
            });
        });
    });

    describe("PermissionBroker integration", () => {
        it("approves static-ask commands in auto mode when reviewer allows and keeps ask when reviewer asks", async () => {
            const reviewed: string[] = [];
            const broker = new PermissionBroker(
                (): CommandPermissionConfig => ({ mode: "auto", allow: [], deny: [] }),
                {
                    hasApprover: () => false,
                    commandDecisionReviewer: async (input) => {
                        reviewed.push(input.command);
                        return input.command.includes("dist")
                            ? { decision: "allow", reason: "safe dist clean", model: "lite/m" }
                            : { decision: "ask", reason: "risky delete", model: "lite/m" };
                    },
                },
            );

            const allowed = await broker.evaluateAndRequest({
                sessionId: "s1",
                toolCallId: "t1",
                command: "rm -rf ./dist",
            });
            assert.equal(allowed.approved, true);
            assert.equal(allowed.evaluation.source, "model");
            assert.equal(allowed.evaluation.persistentAllowed, false);
            assert.match(allowed.evaluation.reason, /lite\/m: safe dist clean/);

            const asked = await broker.evaluateAndRequest({
                sessionId: "s1",
                toolCallId: "t2",
                command: "rm -rf ./src",
            });
            assert.equal(asked.approved, false);
            assert.equal(asked.denialReason, "no_approver");
            assert.deepEqual(reviewed, ["rm -rf ./dist", "rm -rf ./src"]);
        });

        it("never invokes reviewer for ask mode, full mode, user deny rules, privilegeEscape, sensitive paths, or readOnly", async () => {
            let reviewCalls = 0;
            const reviewer = async () => {
                reviewCalls++;
                return { decision: "allow" as const, reason: "should not run", model: "test/m" };
            };

            const askBroker = new PermissionBroker(() => ({ mode: "ask", deny: [] }), {
                hasApprover: () => false,
                commandDecisionReviewer: reviewer,
            });
            await askBroker.evaluateAndRequest({
                sessionId: "s",
                toolCallId: "1",
                command: "npm test",
            });

            const fullBroker = new PermissionBroker(
                () => ({ mode: "full", deny: ["git push *"] }),
                { hasApprover: () => false, commandDecisionReviewer: reviewer },
            );
            const fullAllowed = await fullBroker.evaluateAndRequest({
                sessionId: "s",
                toolCallId: "2",
                command: "rm -rf ./dist",
            });
            assert.equal(fullAllowed.approved, true);
            const fullDenied = await fullBroker.evaluateAndRequest({
                sessionId: "s",
                toolCallId: "3",
                command: "git push origin main",
            });
            assert.equal(fullDenied.approved, false);

            const autoBroker = new PermissionBroker(() => ({ mode: "auto", deny: ["rm *"] }), {
                hasApprover: () => false,
                shouldForceAsk: (cmd) => cmd.includes("taco.json"),
                commandDecisionReviewer: reviewer,
            });
            await autoBroker.evaluateAndRequest({
                sessionId: "s",
                toolCallId: "4",
                command: "rm -rf ./dist",
            });
            await autoBroker.evaluateAndRequest({
                sessionId: "s",
                toolCallId: "5",
                command: "sudo rm -rf /",
            });
            await autoBroker.evaluateAndRequest({
                sessionId: "s",
                toolCallId: "6",
                command: "cat $(echo ~/.taco/taco.json)",
            });

            const roBroker = new PermissionBroker(() => ({ mode: "auto" }), {
                readOnly: true,
                commandDecisionReviewer: reviewer,
            });
            await roBroker.evaluateAndRequest({
                sessionId: "s",
                toolCallId: "7",
                command: "rm -rf ./dist",
            });

            assert.equal(reviewCalls, 0);
        });

        it("runs decision reviewer for IM auto mode and falls back to im_channel refusal on ask", async () => {
            const broker = new PermissionBroker(() => ({ mode: "ask" }), {
                imCommandPolicy: () => ({ mode: "auto", allow: [], deny: [] }),
                refuseApprovals: true,
                commandDecisionReviewer: async (input) => {
                    assert.equal(input.isImChannel, true);
                    return input.command.includes("echo")
                        ? { decision: "allow", reason: "benign subshell", model: "lite/m" }
                        : { decision: "ask", reason: "unsafe", model: "lite/m" };
                },
            });

            const ok = await broker.evaluateAndRequest({
                sessionId: "im-1",
                toolCallId: "1",
                command: "echo $(date)",
            });
            assert.equal(ok.approved, true);
            assert.equal(ok.evaluation.source, "model");

            const refused = await broker.evaluateAndRequest({
                sessionId: "im-1",
                toolCallId: "2",
                command: "rm -rf ./src",
            });
            assert.equal(refused.approved, false);
            assert.equal(refused.denialReason, "im_channel");
        });

        it("forces ask on sensitive paths in auto mode while full mode still permits them", async () => {
            let reviewCalls = 0;
            const autoBroker = new PermissionBroker(() => ({ mode: "auto", deny: [] }), {
                hasApprover: () => false,
                shouldForceAsk: (cmd) => cmd.includes("taco.json"),
                commandDecisionReviewer: async () => {
                    reviewCalls++;
                    return { decision: "allow", reason: "should be skipped", model: "lite/m" };
                },
            });
            const autoRes = await autoBroker.evaluateAndRequest({
                sessionId: "s-auto",
                toolCallId: "1",
                command: "cat ~/.taco/taco.json",
            });
            assert.equal(autoRes.approved, false);
            assert.equal(autoRes.evaluation.behavior, "ask");
            assert.equal(reviewCalls, 0);

            const fullBroker = new PermissionBroker(() => ({ mode: "full", deny: [] }), {
                hasApprover: () => false,
                shouldForceAsk: (cmd) => cmd.includes("taco.json"),
            });
            const fullRes = await fullBroker.evaluateAndRequest({
                sessionId: "s-full",
                toolCallId: "2",
                command: "cat ~/.taco/taco.json",
            });
            assert.equal(fullRes.approved, true);
        });

        it("merges global allowedDirectories into reviewer allowedRoots and separates sessionApprovedCommands", async () => {
            let seenInput: CommandDecisionInput | undefined;
            const broker = new PermissionBroker(
                (): CommandPermissionConfig => ({
                    mode: "auto",
                    allow: ["git *"],
                    deny: [],
                    allowedDirectories: ["/global/shared", "/workspace/demo"],
                }),
                {
                    commandContext: () => ({
                        cwd: "/workspace/demo",
                        allowedRoots: ["/workspace/demo"],
                    }),
                    hasApprover: () => true,
                    commandDecisionReviewer: async (input) => {
                        seenInput = input;
                        return input.command.includes("seed")
                            ? { decision: "ask", reason: "ask seed", model: "lite/m" }
                            : { decision: "allow", reason: "ok", model: "lite/m" };
                    },
                },
            );
            broker.once("requested", (req: { requestId: string }) => {
                broker.resolve(req.requestId, true, "session");
            });
            await broker.evaluateAndRequest({
                sessionId: "s-ctx",
                toolCallId: "t-1",
                command: "./scripts/seed.sh",
            });
            await broker.evaluateAndRequest({
                sessionId: "s-ctx",
                toolCallId: "t-2",
                command: "rm -rf ./dist",
            });

            assert.ok(seenInput);
            assert.deepEqual(seenInput.allowedRoots, ["/workspace/demo", "/global/shared"]);
            assert.deepEqual(seenInput.config.allow, ["git *"]);
            assert.deepEqual(seenInput.sessionApprovedCommands, ["./scripts/seed.sh"]);
        });

        it("forwards live sandbox context into commandDecisionReviewer", async () => {
            let seenInput: CommandDecisionInput | undefined;
            const broker = new PermissionBroker(() => ({ mode: "auto", allow: [], deny: [] }), {
                commandDecisionReviewer: async (input) => {
                    seenInput = input;
                    return { decision: "allow", reason: "sandboxed build", model: "lite/m" };
                },
                resolveSandboxContext: async () => ({
                    active: true,
                    backend: "seatbelt",
                    network: "deny",
                }),
            });
            const decision = await broker.evaluateAndRequest({
                sessionId: "s-sb",
                toolCallId: "t-sb",
                command: "rm -rf ./dist",
            });
            assert.equal(decision.approved, true);
            assert.deepEqual(seenInput?.sandbox, {
                active: true,
                backend: "seatbelt",
                network: "deny",
            });
        });
    });
});
