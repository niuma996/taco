import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
    type AgentApp,
    type AgentCapabilities,
    agent as createAgentApp,
    type InitializeRequest,
    type LoadSessionRequest,
    methods,
    type NewSessionRequest,
    type NewSessionResponse,
    type PromptRequest,
    type ResumeSessionRequest,
    type SessionUpdate,
    type StopReason,
} from "@agentclientprotocol/sdk";
import { asSessionId } from "@taco-ai/protocol";
import type { SubagentProgressSink } from "../../src/agents/types.ts";
import type { AgentMessage } from "../../src/runtime/pi/types.ts";
import {
    buildAcpClientApp,
    initializeAcpClient,
} from "../../src/runtime/subagent/acp/acpClient.ts";
import type { SpawnedAcpProcess } from "../../src/runtime/subagent/acp/acpProcess.ts";
import {
    type RunAcpSubagentArgs,
    runAcpSubagent,
} from "../../src/runtime/subagent/acp/acpRunner.ts";

const subSessionId = asSessionId("acp-child");

type Seen = {
    initialize?: InitializeRequest;
    newSession?: NewSessionRequest;
    loadSession?: LoadSessionRequest;
    resumeSession?: ResumeSessionRequest;
    prompt?: PromptRequest;
    cancelled?: boolean;
    permission?: { kind?: string };
};

/**
 * In-process fake agent. Handlers record what the client sent and drive one
 * scripted prompt turn; updates flow through the real client handlers, so the
 * transcript and the permission gate run unmodified.
 */
function fakeAgentApp(options: {
    capabilities?: AgentCapabilities;
    answer?: (update: (update: SessionUpdate) => Promise<void>) => Promise<StopReason>;
    newSession?: (params: NewSessionRequest) => NewSessionResponse;
    seen?: Seen;
}): AgentApp {
    const seen = options.seen ?? {};
    const app = createAgentApp();
    app.onRequest(methods.agent.initialize, ({ params }) => {
        seen.initialize = params;
        return {
            protocolVersion: params.protocolVersion,
            agentCapabilities: options.capabilities ?? {},
            agentInfo: { name: "fake-acp", version: "0.0.0" },
        };
    });
    app.onRequest(methods.agent.session.new, ({ params }) => {
        seen.newSession = params;
        return options.newSession?.(params) ?? { sessionId: "native-1" };
    });
    app.onRequest(methods.agent.session.load, ({ params }) => {
        seen.loadSession = params;
        return {};
    });
    app.onRequest(methods.agent.session.resume, ({ params }) => {
        seen.resumeSession = params;
        return {};
    });
    app.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        seen.prompt = params;
        const stopReason = await (options.answer?.((update) =>
            client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update,
            }),
        ) ?? "end_turn");
        return { stopReason };
    });
    app.onNotification(methods.agent.session.cancel, () => {
        seen.cancelled = true;
    });
    return app;
}

function textAnswer(text: string): NonNullable<Parameters<typeof fakeAgentApp>[0]["answer"]> {
    return async (update) => {
        await update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
        });
        return "end_turn";
    };
}

/** A live child that just sleeps; the client never talks to its stdio. */
function fakeSpawn(): SpawnedAcpProcess {
    return { child: spawn("sleep", ["30"]), stderrTail: () => "" };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

function baseArgs(
    agentApp: AgentApp,
    over: Partial<RunAcpSubagentArgs> = {},
    updates: string[] = [],
    appended: AgentMessage[] = [],
): RunAcpSubagentArgs {
    return {
        subSessionId,
        agentType: "acp-reviewer",
        prompt: "review it",
        config: { command: "fake-agent" },
        cwd: "/work",
        allowedRoots: ["/work"],
        abortController: new AbortController(),
        appendMessages: async (messages) => {
            appended.push(...messages);
        },
        onUpdate: ((update: { content: unknown }, options?: { checkpoint?: true }) => {
            updates.push(
                `${options?.checkpoint ? "checkpoint" : "live"}:${JSON.stringify(update.content)}`,
            );
        }) as SubagentProgressSink,
        spawnProcess: fakeSpawn,
        startClient: (_spawned, options) =>
            initializeAcpClient(buildAcpClientApp(options).connect(agentApp), options.permissions),
        ...over,
    };
}

describe("runAcpSubagent", () => {
    let tempDir: string;
    before(() => {
        tempDir = mkdtempSync(join(tmpdir(), "taco-acprunner-"));
    });
    after(() => rmSync(tempDir, { recursive: true, force: true }));

    it("runs a fresh session, forwards the role prompt and persists the native id", async () => {
        const seen: Seen = {};
        const app = fakeAgentApp({
            capabilities: { loadSession: true },
            answer: textAnswer("done"),
            seen,
        });
        const persisted: Array<{ id: string; agentName?: string }> = [];
        const updates: string[] = [];
        const result = await runAcpSubagent(
            baseArgs(
                app,
                {
                    rolePrompt: "be precise",
                    config: {
                        command: "fake-agent",
                        model: "gpt-x",
                        mcpServers: [
                            {
                                type: "http",
                                name: "web",
                                url: "https://mcp.example",
                                headers: { token: "abc" },
                            },
                            {
                                name: "local",
                                command: "mcp-server",
                                args: ["--fast"],
                                env: { A: "1" },
                            },
                        ],
                    },
                    onSessionId: async (id, agentName) => {
                        persisted.push({ id, agentName });
                    },
                },
                updates,
            ),
        );
        assert.deepEqual(result, { subSessionId, resultText: "done", isError: false });
        // The role prompt degrades to a first-prompt prefix when the agent
        // advertises no systemPrompt capability.
        assert.deepEqual(seen.prompt?.prompt, [{ type: "text", text: "be precise\n\nreview it" }]);
        assert.deepEqual(seen.newSession, {
            cwd: "/work",
            mcpServers: [
                {
                    type: "http",
                    name: "web",
                    url: "https://mcp.example",
                    headers: [{ name: "token", value: "abc" }],
                },
                {
                    name: "local",
                    command: "mcp-server",
                    args: ["--fast"],
                    env: [{ name: "A", value: "1" }],
                },
            ],
        });
        // No model config option on this agent: best-effort selection is skipped.
        assert.deepEqual(persisted, [{ id: "native-1", agentName: "fake-acp" }]);
        // Fresh spawn announces not_resumable, then flips to resumable once the
        // agent hands out its id.
        assert.match(updates[0] ?? "", /^checkpoint:/);
        assert.match(updates[0] ?? "", /cannot be resumed/);
        assert.match(updates[1] ?? "", /^checkpoint:/);
        assert.match(updates[1] ?? "", /resume that session/);
    });

    it("declares fenced fs and no terminal in the initialize handshake", async () => {
        const seen: Seen = {};
        const app = fakeAgentApp({ answer: textAnswer("ok"), seen });
        await runAcpSubagent(baseArgs(app));
        assert.equal(seen.initialize?.clientInfo?.name, "taco");
        assert.deepEqual(seen.initialize?.clientCapabilities?.fs, {
            readTextFile: true,
            writeTextFile: false,
        });
        assert.equal(seen.initialize?.clientCapabilities?.terminal, false);

        const seenWrite: Seen = {};
        const writeApp = fakeAgentApp({ answer: textAnswer("ok"), seen: seenWrite });
        await runAcpSubagent(
            baseArgs(writeApp, {
                config: { command: "fake-agent", permissions: "workspace-write" },
            }),
        );
        assert.deepEqual(seenWrite.initialize?.clientCapabilities?.fs, {
            readTextFile: true,
            writeTextFile: true,
        });
    });

    it("sends the role prompt as an append-mode system prompt when advertised", async () => {
        const seen: Seen = {};
        const app = fakeAgentApp({
            capabilities: { sessionCapabilities: { systemPrompt: {} } },
            answer: textAnswer("ok"),
            seen,
        });
        const result = await runAcpSubagent(baseArgs(app, { rolePrompt: "be precise" }));
        assert.equal(result.isError, false);
        assert.deepEqual(seen.newSession?.systemPrompt, {
            mode: "append",
            content: [{ type: "text", text: "be precise" }],
        });
        assert.deepEqual(seen.prompt?.prompt, [{ type: "text", text: "review it" }]);
    });

    it("gates the agent's permission request through the read-only profile", async () => {
        const seen: Seen = {};
        const gated = createAgentApp();
        gated.onRequest(methods.agent.initialize, ({ params }) => ({
            protocolVersion: params.protocolVersion,
            agentCapabilities: {},
        }));
        gated.onRequest(methods.agent.session.new, () => ({ sessionId: "native-1" }));
        gated.onRequest(methods.agent.session.prompt, async ({ client }) => {
            const outcome = await client.request(methods.client.session.requestPermission, {
                sessionId: "native-1",
                toolCall: { toolCallId: "call-1", title: "Edit file", kind: "edit" },
                options: [
                    { optionId: "allow", name: "Allow once", kind: "allow_once" },
                    { optionId: "reject", name: "Reject once", kind: "reject_once" },
                ],
            });
            seen.permission = { kind: JSON.stringify(outcome) };
            await client.notify(methods.client.session.update, {
                sessionId: "native-1",
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "ok" },
                },
            });
            return { stopReason: "end_turn" as StopReason };
        });
        const result = await runAcpSubagent(baseArgs(gated));
        assert.equal(result.isError, false);
        // read-only denies an edit: the reject option is selected, never allow.
        assert.equal(
            seen.permission?.kind,
            '{"outcome":{"outcome":"selected","optionId":"reject"}}',
        );
    });

    it("aborts via session/cancel and reports the run as aborted", async () => {
        const seen: Seen = {};
        const gate = deferred<StopReason>();
        const app = fakeAgentApp({
            answer: async () => gate.promise,
            seen,
        });
        const abortController = new AbortController();
        const run = runAcpSubagent(baseArgs(app, { abortController }));
        // Wait until the prompt request reached the agent, then abort.
        while (seen.prompt === undefined) await new Promise((resolve) => setTimeout(resolve, 1));
        abortController.abort();
        while (seen.cancelled !== true) await new Promise((resolve) => setTimeout(resolve, 1));
        gate.resolve("cancelled");
        const result = await run;
        assert.equal(result.aborted, true);
        assert.equal(result.isError, true);
        assert.match(result.resultText, /stopped/i);
    });

    it("prefers session/resume when the agent advertises it", async () => {
        const seen: Seen = {};
        const app = fakeAgentApp({
            capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
            answer: textAnswer("resumed answer"),
            seen,
        });
        const result = await runAcpSubagent(baseArgs(app, { resumeSessionId: "native-9" }));
        assert.deepEqual(result, {
            subSessionId,
            resultText: "resumed answer",
            isError: false,
        });
        assert.equal(seen.resumeSession?.sessionId, "native-9");
        assert.equal(seen.loadSession, undefined);
        // A resume never re-applies the role prompt prefix.
        assert.deepEqual(seen.prompt?.prompt, [{ type: "text", text: "review it" }]);
    });

    it("falls back to session/load and drops the replayed history", async () => {
        const seen: Seen = {};
        const replay: SessionUpdate = {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "old history" },
        };
        const app = createAgentApp();
        app.onRequest(methods.agent.initialize, ({ params }) => ({
            protocolVersion: params.protocolVersion,
            agentCapabilities: { loadSession: true },
        }));
        app.onRequest(methods.agent.session.load, async ({ params, client }) => {
            seen.loadSession = params;
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: replay,
            });
            return {};
        });
        app.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            seen.prompt = params;
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "fresh" },
                },
            });
            return { stopReason: "end_turn" as StopReason };
        });
        const appended: AgentMessage[] = [];
        const result = await runAcpSubagent(
            baseArgs(app, { resumeSessionId: "native-9" }, [], appended),
        );
        assert.equal(result.resultText, "fresh");
        assert.equal(seen.loadSession?.sessionId, "native-9");
        const persistedText = JSON.stringify(appended);
        assert.ok(!persistedText.includes("old history"), "replay must not be persisted");
        assert.ok(persistedText.includes("fresh"));
    });

    it("fails clearly when the agent cannot resume sessions", async () => {
        const app = fakeAgentApp({ answer: textAnswer("unreachable") });
        const result = await runAcpSubagent(baseArgs(app, { resumeSessionId: "native-9" }));
        assert.equal(result.isError, true);
        assert.match(result.resultText, /cannot resume sessions/);
        assert.match(result.resultText, /fake-acp/);
    });

    it("fails when the process cannot be spawned", async () => {
        const app = fakeAgentApp({ answer: textAnswer("unreachable") });
        const result = await runAcpSubagent(
            baseArgs(app, {
                spawnProcess: () => {
                    throw new Error("spawn fake-agent ENOENT");
                },
            }),
        );
        assert.equal(result.isError, true);
        assert.match(result.resultText, /ENOENT/);
    });

    it("fails when the client handshake fails", async () => {
        const app = fakeAgentApp({ answer: textAnswer("unreachable") });
        const result = await runAcpSubagent(
            baseArgs(app, {
                startClient: () => Promise.reject(new Error("handshake failed")),
            }),
        );
        assert.equal(result.isError, true);
        assert.match(result.resultText, /handshake failed/);
    });

    it("maps max_tokens to a partial result", async () => {
        const app = fakeAgentApp({
            answer: async (update) => {
                await update({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "half an answer" },
                });
                return "max_tokens";
            },
        });
        const result = await runAcpSubagent(baseArgs(app));
        assert.equal(result.isError, false);
        assert.equal(result.partial, true);
        assert.match(result.resultText, /\[partial: agent stopped with max_tokens\]/);
        assert.match(result.resultText, /half an answer/);
    });

    it("disables fs/write_text_file under the read-only permission profile", async () => {
        const seen: Seen = {};
        let writeRejected = false;
        const app = createAgentApp();
        app.onRequest(methods.agent.initialize, ({ params }) => {
            seen.initialize = params;
            return {
                protocolVersion: params.protocolVersion,
                agentCapabilities: {},
                agentInfo: { name: "fake-acp", version: "0.0.0" },
            };
        });
        app.onRequest(methods.agent.session.new, () => ({ sessionId: "native-1" }));
        app.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            try {
                await client.request(methods.client.fs.writeTextFile, {
                    sessionId: params.sessionId,
                    path: join(tempDir, "blocked.txt"),
                    content: "should fail",
                });
            } catch {
                writeRejected = true;
            }
            await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "checked" },
                },
            });
            return { stopReason: "end_turn" as StopReason };
        });
        const result = await runAcpSubagent(
            baseArgs(app, {
                cwd: tempDir,
                allowedRoots: [tempDir],
                config: { command: "fake-agent", permissions: "read-only" },
            }),
        );
        assert.equal(result.isError, false);
        assert.equal(seen.initialize?.clientCapabilities?.fs?.writeTextFile, false);
        assert.equal(writeRejected, true);
    });

    it("catches async ENOENT from a real child process spawn without crashing", async () => {
        const result = await runAcpSubagent({
            subSessionId,
            agentType: "acp-missing",
            prompt: "hello",
            config: { command: "taco-nonexistent-acp-binary-99999" },
            cwd: tempDir,
            allowedRoots: [tempDir],
            abortController: new AbortController(),
            appendMessages: async () => {},
        });
        assert.equal(result.isError, true);
        assert.match(result.resultText, /ENOENT|EPERM/);
    });

    it("runs a real stdio ACP echo agent end-to-end", async () => {
        const echoAgent = fileURLToPath(new URL("../fixtures/acpEchoAgent.mjs", import.meta.url));
        const appended: AgentMessage[] = [];
        const result = await runAcpSubagent({
            subSessionId,
            agentType: "acp-echo",
            prompt: "hello from real stdio",
            rolePrompt: "echo",
            config: { command: process.execPath, args: [echoAgent], permissions: "read-only" },
            cwd: tempDir,
            allowedRoots: [tempDir],
            abortController: new AbortController(),
            appendMessages: async (messages) => {
                appended.push(...messages);
            },
        });
        assert.equal(result.isError, false);
        assert.match(result.resultText, /hello from real stdio/);
        assert.ok(appended.some((m) => m.role === "assistant"));
    });
});
