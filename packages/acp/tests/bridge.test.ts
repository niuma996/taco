/**
 * TacoAcpBridge — lifecycle and routing behavior against a fake daemon and a
 * fake editor. These cover what the pure translation tests cannot: ordering,
 * ownership of ephemeral MCP sessions, permission races and disconnect cleanup.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AgentContext } from "@agentclientprotocol/sdk";
import type { ServerPush } from "@taco-ai/protocol";
import { asSessionId } from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import { type DaemonConnection, TacoAcpBridge } from "../src/bridge.js";

interface Call {
    method: string;
    params: Record<string, unknown>;
}

class FakeDaemon implements DaemonConnection {
    readonly calls: Call[] = [];
    closed = false;
    private readonly pushHandlers = new Set<(push: ServerPush) => void>();
    responder: (method: string, params: Record<string, unknown>) => unknown = () => undefined;

    async call<TParams, TResult>(method: string, params: TParams): Promise<TResult> {
        this.calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
        return (await this.responder(method, (params ?? {}) as Record<string, unknown>)) as TResult;
    }

    onPush(handler: (push: ServerPush) => void): () => void {
        this.pushHandlers.add(handler);
        return () => this.pushHandlers.delete(handler);
    }

    async close(): Promise<void> {
        this.closed = true;
    }

    emit(push: ServerPush): void {
        for (const handler of this.pushHandlers) handler(push);
    }

    methods(): string[] {
        return this.calls.map((call) => call.method);
    }
}

class FakeClient {
    readonly notifications: Array<{ method: string; params: unknown }> = [];
    requestImpl: (method: string, params: unknown) => Promise<unknown> = async () => ({
        outcome: { outcome: "cancelled" },
    });

    async notify(method: string, params: unknown): Promise<void> {
        this.notifications.push({ method, params });
    }

    async request(method: string, params: unknown): Promise<unknown> {
        return this.requestImpl(method, params);
    }

    updates(): Array<{ sessionId: string; update: { sessionUpdate: string } }> {
        return this.notifications
            .filter((n) => n.method === "session/update")
            .map((n) => n.params as { sessionId: string; update: { sessionUpdate: string } });
    }
}

function serverPush(method: string, params: unknown, session?: string): ServerPush {
    return {
        jsonrpc: "2.0",
        method,
        workspace: "/w",
        ...(session ? { session: asSessionId(session) } : {}),
        params,
    } as ServerPush;
}

function messageUpdate(delta: string): unknown {
    return {
        event: {
            type: "message_update",
            runId: "r",
            message: { role: "assistant", content: [], timestamp: 0 },
            assistantMessageEvent: { type: "text_delta", delta },
        },
    };
}

function created(
    sessionId: string,
    overrides: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        sessionId,
        filePath: `/sessions/${sessionId}.jsonl`,
        assistantMessage: null,
        ...overrides,
    };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup() {
    const daemon = new FakeDaemon();
    const client = new FakeClient();
    const logs: string[] = [];
    const bridge = new TacoAcpBridge(daemon, (line) => logs.push(line));
    bridge.setClient(client as unknown as AgentContext);
    bridge.start();
    return { daemon, client, bridge, logs };
}

describe("TacoAcpBridge — sessions", () => {
    it("mounts the request's MCP servers and owns the session", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method) =>
            method === "session.create"
                ? created("s1", { ephemeralMcpState: "mounted" })
                : undefined;

        const result = await bridge.newSession({
            cwd: "/w",
            mcpServers: [{ name: "svc", command: "run", args: [], env: [] }],
        });

        assert.equal(result.sessionId, "s1");
        const create = daemon.calls.find((call) => call.method === "session.create");
        assert.equal((create?.params.ephemeralMcpServers as unknown[]).length, 1);
    });

    it("fails loudly when the daemon does not mount the MCP servers", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method) =>
            method === "session.create"
                ? created("s1", { ephemeralMcpState: "conflict" })
                : undefined;

        await assert.rejects(
            bridge.newSession({
                cwd: "/w",
                mcpServers: [{ name: "svc", command: "run", args: [], env: [] }],
            }),
            /did not mount/,
        );
    });

    it("binds only after history replay so live pushes cannot interleave", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = (method) => {
            if (method === "session.attach") {
                return { attached: true, ephemeralMcpState: "mounted" };
            }
            if (method === "session.history") {
                // A live push racing the replay must be dropped, not merged.
                daemon.emit(serverPush("session.event", messageUpdate("live"), "s1"));
                return {
                    sessionId: "s1",
                    leafEntryId: "1",
                    entries: [
                        {
                            id: "1",
                            parentId: null,
                            type: "message",
                            payload: { role: "user", content: "hello", timestamp: 1 },
                            timestamp: "2026-01-01T00:00:00Z",
                        },
                    ],
                };
            }
            return undefined;
        };

        await bridge.loadSession({ sessionId: "s1", cwd: "/w", mcpServers: [] });
        await settle();

        assert.deepEqual(
            client.updates().map((u) => u.update.sessionUpdate),
            ["user_message_chunk"],
        );

        // After the replay the binding is live and pushes flow again.
        daemon.emit(serverPush("session.event", messageUpdate("after"), "s1"));
        await settle();
        assert.equal(client.updates().length, 2);
    });

    it("drops a deleted session and rejects later prompts", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method) => (method === "session.create" ? created("s1") : undefined);
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        daemon.emit(serverPush("session.deleted", {}, "s1"));
        await settle();

        await assert.rejects(
            bridge.prompt({ sessionId: "s1", prompt: [{ type: "text", text: "hi" }] }),
            /not found|Resource/i,
        );
    });

    it("releases every session it attached on stop", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method, params) => {
            if (method !== "session.create") return undefined;
            return params.ephemeralMcpServers
                ? created("with-mcp", { ephemeralMcpState: "mounted" })
                : created("plain");
        };
        await bridge.newSession({
            cwd: "/w",
            mcpServers: [{ name: "svc", command: "run", args: [], env: [] }],
        });
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        await bridge.stop();

        const detached = daemon.calls.filter((call) => call.method === "session.detach");
        assert.deepEqual(
            detached.map((call) => call.params.sessionId),
            ["with-mcp", "plain"],
        );
        assert.equal(daemon.closed, true);
    });

    it("releases its reference when the replay fails after the attach", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = (method) => {
            if (method === "session.attach") {
                return { attached: true, ephemeralMcpState: "mounted" };
            }
            if (method === "session.history") {
                return {
                    sessionId: "s1",
                    leafEntryId: "1",
                    entries: [
                        {
                            id: "1",
                            parentId: null,
                            type: "message",
                            payload: { role: "user", content: "hello", timestamp: 1 },
                            timestamp: "2026-01-01T00:00:00Z",
                        },
                    ],
                };
            }
            return undefined;
        };
        client.notify = async () => {
            throw new Error("editor went away");
        };

        await assert.rejects(
            bridge.loadSession({ sessionId: "s1", cwd: "/w", mcpServers: [] }),
            /editor went away/,
        );

        const detached = daemon.calls.filter((call) => call.method === "session.detach");
        assert.deepEqual(
            detached.map((call) => call.params.sessionId),
            ["s1"],
        );
    });
});

describe("TacoAcpBridge — prompt", () => {
    it("reports a stopped turn as cancelled", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method) => {
            if (method === "session.create") return created("s1");
            if (method === "session.prompt")
                throw new RpcRemoteError("aborted", "session.prompt aborted");
            return undefined;
        };
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        const response = await bridge.prompt({
            sessionId: "s1",
            prompt: [{ type: "text", text: "hi" }],
        });
        assert.equal(response.stopReason, "cancelled");
    });

    it("ends the turn with the provider error surfaced in _meta", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method) => {
            if (method === "session.create") return created("s1");
            if (method === "session.prompt") {
                return {
                    assistantMessage: {
                        role: "assistant",
                        content: [],
                        timestamp: 0,
                        stopReason: "error",
                        errorMessage: "provider exploded",
                    },
                };
            }
            return undefined;
        };
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        const response = await bridge.prompt({
            sessionId: "s1",
            prompt: [{ type: "text", text: "hi" }],
        });
        assert.equal(response.stopReason, "end_turn");
        assert.deepEqual(response._meta, { taco: {}, errorMessage: "provider exploded" });
    });
});

describe("TacoAcpBridge — pushes", () => {
    it("serializes pushes per session", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = (method) => (method === "session.create" ? created("s1") : undefined);
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        daemon.emit(serverPush("session.event", messageUpdate("a"), "s1"));
        daemon.emit(serverPush("session.event", messageUpdate("b"), "s1"));
        await settle();

        const texts = client
            .updates()
            .map((u) => (u.update as unknown as { content: { text: string } }).content.text);
        assert.deepEqual(texts, ["a", "b"]);
    });
});

describe("TacoAcpBridge — permissions", () => {
    function permissionPush(requestId: string, sessionId: string, display?: string) {
        return serverPush(
            "command_permission.requested",
            {
                requestId,
                sessionId,
                ...(display ? { displaySessionId: display } : {}),
                toolCallId: "t1",
                command: "rm -rf build",
                evaluation: {},
                kind: "command",
            },
            display ?? sessionId,
        );
    }

    it("routes a subagent's approval through the root session", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = (method) => (method === "session.create" ? created("root") : undefined);
        await bridge.newSession({ cwd: "/w", mcpServers: [] });
        client.requestImpl = async () => ({
            outcome: { outcome: "selected", optionId: "allow_once" },
        });

        daemon.emit(permissionPush("r1", "child", "root"));
        await settle();

        const resolve = daemon.calls.find((call) => call.method === "commandPermission.resolve");
        assert.deepEqual(resolve?.params, {
            workspace: "/w",
            requestId: "r1",
            approved: true,
            scope: "once",
        });
    });

    it("does not resolve twice when the daemon settles first", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = (method) => (method === "session.create" ? created("root") : undefined);
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        let answer!: (value: unknown) => void;
        client.requestImpl = () =>
            new Promise((resolve) => {
                answer = resolve;
            });

        daemon.emit(permissionPush("r1", "root"));
        await settle();
        daemon.emit(
            serverPush("command_permission.resolved", { requestId: "r1", approved: true }, "root"),
        );
        await settle();
        answer({ outcome: { outcome: "selected", optionId: "allow_once" } });
        await settle();

        assert.equal(
            daemon.calls.some((call) => call.method === "commandPermission.resolve"),
            false,
        );
    });
});

describe("TacoAcpBridge — phase 2 surface", () => {
    const contextInfo = {
        modelId: "claude",
        provider: "anthropic",
        contextWindow: 1000,
        usedTokens: 10,
        ratio: 0.01,
        thinkingLevel: "medium",
    };

    function phase2Responder(method: string): unknown {
        switch (method) {
            case "session.create":
                return created("s1");
            case "session.attach":
                return { attached: true };
            case "session.listModels":
                return { models: [{ provider: "anthropic", id: "claude", name: "Claude" }] };
            case "session.contextInfo":
                return contextInfo;
            case "skills.list":
                return { skills: [{ name: "deploy", description: "Deploy the app" }] };
            case "session.prompt":
                return {
                    assistantMessage: {
                        role: "assistant",
                        content: [{ type: "text", text: "done" }],
                        timestamp: 0,
                        stopReason: "stop",
                    },
                };
            default:
                return undefined;
        }
    }

    it("returns config options and advertises slash commands on new", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = phase2Responder;

        const result = await bridge.newSession({ cwd: "/w", mcpServers: [] });

        assert.deepEqual(result.configOptions, [
            {
                type: "select",
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "anthropic/claude",
                options: [{ value: "anthropic/claude", name: "Claude", description: "anthropic" }],
            },
            {
                type: "select",
                id: "thinkingLevel",
                name: "Thinking level",
                category: "thought_level",
                currentValue: "medium",
                options: [
                    { value: "off", name: "off" },
                    { value: "minimal", name: "minimal" },
                    { value: "low", name: "low" },
                    { value: "medium", name: "medium" },
                    { value: "high", name: "high" },
                    { value: "xhigh", name: "xhigh" },
                    { value: "max", name: "max" },
                ],
            },
        ]);
        assert.equal(
            client.notifications.some(
                (n) =>
                    (n.params as { update: { sessionUpdate: string } }).update.sessionUpdate ===
                    "available_commands_update",
            ),
            false,
            "available_commands_update must not precede the session/new response",
        );
        await new Promise((r) => setImmediate(r));
        await Promise.resolve();
        const commands = client.notifications.find(
            (n) =>
                (n.params as { update: { sessionUpdate: string } }).update.sessionUpdate ===
                "available_commands_update",
        );
        const names = (
            commands?.params as { update: { availableCommands: Array<{ name: string }> } }
        ).update.availableCommands.map((command) => command.name);
        assert.deepEqual(names, ["compact", "checkpoints", "skill:deploy"]);
    });

    it("negotiates newer client protocol versions down to PROTOCOL_VERSION and rejects older ones", () => {
        const { bridge } = setup();
        const higher = bridge.initialize({ protocolVersion: 99, clientCapabilities: {} });
        assert.equal(higher.protocolVersion, 1);
        assert.throws(() => bridge.initialize({ protocolVersion: 0, clientCapabilities: {} }));
    });

    it("applies a model change through session.setModel", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = phase2Responder;
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        const response = await bridge.setConfigOption({
            sessionId: "s1",
            configId: "model",
            value: "anthropic/claude",
        });

        const setModel = daemon.calls.find((call) => call.method === "session.setModel");
        assert.deepEqual(setModel?.params, {
            workspace: "/w",
            sessionId: "s1",
            provider: "anthropic",
            modelId: "claude",
        });
        assert.equal(response.configOptions[0]?.type, "select");
        assert.equal(client.updates().at(-1)?.update.sessionUpdate, "config_option_update");
    });

    it("runs /compact locally and reports the outcome", async () => {
        const { daemon, client, bridge } = setup();
        daemon.responder = (method) => {
            if (method === "session.create") return created("s1");
            if (method === "session.attach") return { attached: true };
            if (method === "session.compact") return { ok: true, tokensBefore: 1234 };
            return undefined;
        };
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        const response = await bridge.prompt({
            sessionId: "s1",
            prompt: [{ type: "text", text: "/compact keep the API notes" }],
        });

        const compact = daemon.calls.find((call) => call.method === "session.compact");
        assert.equal(compact?.params.customInstructions, "keep the API notes");
        assert.equal(response.stopReason, "end_turn");
        const text = client.updates().at(-1)?.update as unknown as { content: { text: string } };
        assert.match(text.content.text, /compacted/);
        assert.equal(
            daemon.calls.some((call) => call.method === "session.prompt"),
            false,
        );
    });

    it("rewrites /skill:<name> into a skill request", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = phase2Responder;
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        await bridge.prompt({
            sessionId: "s1",
            prompt: [{ type: "text", text: "/skill:deploy prod" }],
        });

        const prompt = daemon.calls.find((call) => call.method === "session.prompt");
        assert.equal(prompt?.params.text, "Use the skill `deploy`: prod");
    });

    it("stamps the prompt result with a _meta.taco context snapshot", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = phase2Responder;
        await bridge.newSession({ cwd: "/w", mcpServers: [] });

        const response = await bridge.prompt({
            sessionId: "s1",
            prompt: [{ type: "text", text: "hi" }],
        });

        assert.deepEqual((response._meta as { taco: Record<string, unknown> }).taco, {
            model: { provider: "anthropic", id: "claude" },
            contextWindow: 1000,
            usedTokens: 10,
            ratio: 0.01,
            thinkingLevel: "medium",
        });
    });
});

describe("TacoAcpBridge — ephemeral re-mount", () => {
    it("re-sends the session's MCP servers before each prompt", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method) => {
            if (method === "session.create") {
                return created("s1", { ephemeralMcpState: "mounted" });
            }
            if (method === "session.attach") {
                return { attached: true, ephemeralMcpState: "unchanged" };
            }
            if (method === "session.prompt") {
                return {
                    assistantMessage: {
                        role: "assistant",
                        content: [],
                        timestamp: 0,
                        stopReason: "stop",
                    },
                };
            }
            return undefined;
        };
        await bridge.newSession({
            cwd: "/w",
            mcpServers: [{ name: "svc", command: "run", args: [], env: [] }],
        });

        await bridge.prompt({ sessionId: "s1", prompt: [{ type: "text", text: "hi" }] });

        const methods = daemon.methods();
        const attachIndex = methods.indexOf("session.attach");
        const promptIndex = methods.indexOf("session.prompt");
        assert.ok(attachIndex >= 0 && attachIndex < promptIndex);
        const attach = daemon.calls[attachIndex];
        assert.equal((attach?.params.ephemeralMcpServers as unknown[]).length, 1);
    });

    it("refuses to prompt when another client owns the mount", async () => {
        const { daemon, bridge } = setup();
        daemon.responder = (method) => {
            if (method === "session.create") {
                return created("s1", { ephemeralMcpState: "mounted" });
            }
            if (method === "session.attach") {
                return { attached: true, ephemeralMcpState: "conflict" };
            }
            return undefined;
        };
        await bridge.newSession({
            cwd: "/w",
            mcpServers: [{ name: "svc", command: "run", args: [], env: [] }],
        });

        await assert.rejects(
            bridge.prompt({ sessionId: "s1", prompt: [{ type: "text", text: "hi" }] }),
            /already attached without the requested MCP servers/,
        );
        assert.equal(
            daemon.calls.some((call) => call.method === "session.prompt"),
            false,
        );
    });
});
