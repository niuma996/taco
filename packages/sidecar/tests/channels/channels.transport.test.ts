import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import type { MockChannelHandle } from "@taco-ai/builtin-channels/mock";
import { MockChannel, mockChannelManifest } from "@taco-ai/builtin-channels/mock";
import { chunkText, extractReplyText, interruptNoticeText } from "@taco-ai/builtin-channels/reply";
import type { RpcCall, RpcId, RpcResponse, ServerPush } from "@taco-ai/protocol";
import {
    asSessionId,
    asWorkspaceId,
    PushMethods,
    SIDECAR_PROTOCOL_VERSION,
} from "@taco-ai/protocol";
import {
    CREDENTIALS_KEY,
    channelStatePath,
    FileChannelConfigStore,
    hasStoredCredentials,
} from "../../src/channels/channelConfigStore.ts";
import type { ConversationRouter } from "../../src/channels/conversationRouter.ts";
import { DefaultChannelContext } from "../../src/channels/ingress.ts";
import type { ChannelConfig } from "../../src/channels/registry.ts";
import { ChannelRegistry, validateChannelInstanceId } from "../../src/channels/registry.ts";
import type {
    Channel,
    ChannelConfigStore,
    ChannelContext,
    ChannelHandle,
    ChannelManifest,
    Logger,
} from "../../src/channels/types.ts";
import { InboxStore } from "../../src/inbox/inboxStore.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import type { ServerRpcSurface } from "../../src/runtime/serverRpcSurface.ts";
import { ClientSinkRegistry } from "../../src/server/clientSinkRegistry.ts";
import { ConnectionServer } from "../../src/server/connectionServer.ts";
import type { CommandResponse } from "../../src/server/rpcTypes.ts";
import { SidecarServer } from "../../src/server/server.ts";
import type { ServerFrame, Transport } from "../../src/server/transport.ts";
import { type InboundDispatch, stubInboundDispatch } from "../_helpers/inboundDispatch.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";
import { stubModelFetch } from "../_helpers/stubModelFetch.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";
import { asCommandResponse } from "../_helpers/wireReply.ts";

describe("channelConfigStore", () => {
    let home: string;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), "taco-channel-store-"));
    });

    afterEach(() => {
        fs.rmSync(home, { recursive: true, force: true });
    });

    describe("FileChannelConfigStore", () => {
        it("round-trips values through disk", async () => {
            const store = new FileChannelConfigStore("wechat", {}, home);
            await store.set("token", "t-123");

            const reopened = new FileChannelConfigStore("wechat", {}, home);
            assert.equal(reopened.get<string>("token"), "t-123");
        });

        it("writes the state file with 0o600", async () => {
            // POSIX mode bits are a no-op on Windows (see fsPermissions.ts),
            // so the assertion is meaningless there. The production code
            // emits a one-shot warning to make this discoverable, but the
            // ACL a per-user %LOCALAPPDATA% install gives the file is
            // enough to keep sibling accounts off it.
            if (process.platform === "win32") return;

            const store = new FileChannelConfigStore("wechat", {}, home);
            await store.set("token", "t-123");

            const mode = fs.statSync(channelStatePath("wechat", home)).mode & 0o777;
            assert.equal(mode, 0o600);
        });

        it("seeds from the taco.json config block", () => {
            const store = new FileChannelConfigStore("wechat", { appId: "a1" }, home);
            assert.equal(store.get<string>("appId"), "a1");
        });

        it("persisted state wins over the seed on key collision", async () => {
            const first = new FileChannelConfigStore("wechat", { token: "from-config" }, home);
            await first.set("token", "from-runtime");

            const reopened = new FileChannelConfigStore("wechat", { token: "from-config" }, home);
            assert.equal(reopened.get<string>("token"), "from-runtime");
        });

        it("concurrent writes do not lose values", async () => {
            const store = new FileChannelConfigStore("wechat", {}, home);
            await Promise.all([store.set("a", 1), store.set("b", 2), store.set("c", 3)]);

            const reopened = new FileChannelConfigStore("wechat", {}, home);
            assert.equal(reopened.get<number>("a"), 1);
            assert.equal(reopened.get<number>("b"), 2);
            assert.equal(reopened.get<number>("c"), 3);
        });

        it("namespaces state per channelId", async () => {
            await new FileChannelConfigStore("wechat", {}, home).set("token", "wx");
            await new FileChannelConfigStore("feishu", {}, home).set("token", "fs");

            assert.equal(new FileChannelConfigStore("wechat", {}, home).get<string>("token"), "wx");
            assert.equal(new FileChannelConfigStore("feishu", {}, home).get<string>("token"), "fs");
        });

        it("clear removes persisted state and falls back to the seed", async () => {
            const store = new FileChannelConfigStore("wechat", { appId: "a1" }, home);
            await store.set("token", "t-123");
            await store.clear();

            assert.equal(store.get<string>("token"), undefined);
            assert.equal(store.get<string>("appId"), "a1");
            assert.equal(fs.existsSync(channelStatePath("wechat", home)), false);
        });

        it("treats a corrupt state file as empty rather than throwing", () => {
            const file = channelStatePath("wechat", home);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, "{ not json");

            const store = new FileChannelConfigStore("wechat", { appId: "a1" }, home);
            assert.equal(store.get<string>("token"), undefined);
            assert.equal(store.get<string>("appId"), "a1");
        });

        it("rejects an invalid channelId", () => {
            assert.throws(
                () => new FileChannelConfigStore("Bad/ID", {}, home),
                /invalid channelId/,
            );
        });
    });

    describe("hasStoredCredentials", () => {
        it("is false when the channel has no state file", () => {
            assert.equal(hasStoredCredentials("wechat", home), false);
        });

        it("is false when the state file exists without a credentials key", async () => {
            // A seed-only config block (no bind yet) must not read as configured.
            await new FileChannelConfigStore("wechat", {}, home).set("cursor", "c-1");
            assert.equal(hasStoredCredentials("wechat", home), false);
        });

        it("is true once credentials are stored — the contract is disk state", async () => {
            // This is the whole point of probing disk instead of deriving from the
            // bind state: an errored/expired binding still has credentials, so the
            // UI must offer Rebind rather than Bind.
            await new FileChannelConfigStore("wechat", {}, home).set(CREDENTIALS_KEY, {
                uin: "u1",
            });
            assert.equal(hasStoredCredentials("wechat", home), true);
        });

        it("is false after clear (unbind)", async () => {
            const store = new FileChannelConfigStore("wechat", {}, home);
            await store.set(CREDENTIALS_KEY, { uin: "u1" });
            await store.clear();
            assert.equal(hasStoredCredentials("wechat", home), false);
        });

        it("is false for a corrupt state file", () => {
            const file = channelStatePath("wechat", home);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, "{ not json");
            assert.equal(hasStoredCredentials("wechat", home), false);
        });
    });

    describe("aux", () => {
        it("persists companion data beside the main file and removes it on clear", async () => {
            const store = new FileChannelConfigStore("wechat", {}, home);
            const aux = store.aux("quote-index");
            assert.equal(aux.read(), undefined);

            await aux.write({ version: 1, entries: ["a"] });
            const auxPath = path.join(home, "channels", "wechat.quote-index.json");
            assert.equal(fs.existsSync(auxPath), true);
            assert.equal(fs.existsSync(channelStatePath("wechat", home)), false);
            if (process.platform !== "win32") {
                assert.equal(fs.statSync(auxPath).mode & 0o777, 0o600);
            }
            assert.deepEqual(
                new FileChannelConfigStore("wechat", {}, home).aux("quote-index").read(),
                {
                    version: 1,
                    entries: ["a"],
                },
            );

            await store.clear();
            assert.equal(fs.existsSync(auxPath), false);
            assert.equal(aux.read(), undefined);
        });

        it("rejects unsafe aux store names", () => {
            const store = new FileChannelConfigStore("wechat", {}, home);
            assert.throws(() => store.aux("../escape"), /invalid aux store name/);
            assert.throws(() => store.aux("a/b"), /invalid aux store name/);
            assert.throws(() => store.aux(""), /invalid aux store name/);
        });

        it("removes on-disk aux files on clear() from a fresh store instance without affecting siblings", async () => {
            const first = new FileChannelConfigStore("wechat", {}, home);
            await first.aux("quote-index").write({ version: 1, entries: ["w1"] });
            const other = new FileChannelConfigStore("wechat-2", {}, home);
            await other.set(CREDENTIALS_KEY, { token: "keep" });
            await other.aux("quote-index").write({ version: 1, entries: ["w2"] });

            const fresh = new FileChannelConfigStore("wechat", {}, home);
            await fresh.clear();

            assert.equal(
                fs.existsSync(path.join(home, "channels", "wechat.quote-index.json")),
                false,
            );
            assert.equal(fs.existsSync(channelStatePath("wechat-2", home)), true);
            assert.equal(
                fs.existsSync(path.join(home, "channels", "wechat-2.quote-index.json")),
                true,
            );
        });
    });
});

describe("registry", () => {
    function frame(method: string): ServerPush {
        return { method, workspace: "w", session: "s", params: {} } as unknown as ServerPush;
    }

    const mockManifest: ChannelManifest = {
        name: "mock",
        version: "0.1.0",
        capabilities: { maxMessageLength: 4096 },
    };

    function failingResolver(): Channel {
        throw new Error("unknown channel manifest: nope");
    }

    describe("ChannelRegistry", () => {
        it("loadAndStart reports failed channels without throwing", async () => {
            const registry = new ChannelRegistry();
            const result = await registry.loadAndStart(
                [{ channelId: "bad-1", manifest: mockManifest, config: {} }],
                failingResolver,
                () => {
                    throw new Error("ctx");
                },
            );
            assert.equal(result.failed.length, 1);
            assert.equal(result.failed[0].channelId, "bad-1");
            assert.match(result.failed[0].error, /unknown channel manifest/);
        });

        it("loadAndStart resolves the Channel via the factory from manifest.name", async () => {
            const registry = new ChannelRegistry();
            const result = await registry.loadAndStart(
                [{ channelId: "mock-1", manifest: mockManifest, config: {} }],
                () => new MockChannel(),
                () => ({ channelId: "mock-1", config: {} }) as ChannelContext,
            );
            assert.deepEqual(result.started, ["mock-1"]);
            assert.deepEqual(result.failed, []);
            assert.ok(registry.has("mock-1"));
        });

        it("loadAndStart hands each channel its own taco.json config block", async () => {
            const registry = new ChannelRegistry();
            const seen: { channelId: string; config: Record<string, unknown> }[] = [];
            await registry.loadAndStart(
                [{ channelId: "mock-1", manifest: mockManifest, config: { appId: "a1" } }],
                () => new MockChannel(),
                (channelId, config) => {
                    seen.push({ channelId, config });
                    return { channelId, config: {} } as ChannelContext;
                },
            );
            assert.deepEqual(seen, [{ channelId: "mock-1", config: { appId: "a1" } }]);
        });

        it("push delivers frames to the registered channel in order", async () => {
            const registry = new ChannelRegistry();
            const channel = new MockChannel();
            const handle = (await channel.start({} as ChannelContext)) as MockChannelHandle;
            registry.register("mock-1", channel, handle);
            registry.push("mock-1", frame("a"));
            registry.push("mock-1", frame("b"));
            await handle.waitForFrameCount(2);
            const received = handle.receivedFrames;
            assert.deepEqual(
                received.map((f) => f.method),
                ["a", "b"],
            );
        });

        it("stop drains pending pushes before closing the handle", async () => {
            const registry = new ChannelRegistry();
            const channel = new MockChannel();
            let closed = false;
            let releasePush!: () => void;
            const gate = new Promise<void>((resolve) => {
                releasePush = resolve;
            });
            const handle: ChannelHandle = {
                push: async () => {
                    await gate;
                },
                close: async () => {
                    closed = true;
                },
            };
            registry.register("mock-1", channel, handle);
            registry.push("mock-1", frame("a"));
            const stopping = registry.stop("mock-1");
            // stop() is in-flight; close must not have run while the push is pending.
            assert.equal(closed, false);
            releasePush();
            await stopping;
            assert.equal(closed, true);
            assert.equal(registry.has("mock-1"), false);
        });

        it("stopAll closes remaining channels and retains failed channels for retry", async () => {
            const registry = new ChannelRegistry();
            const calls: string[] = [];
            const failure = new Error("close failed");
            let failClose = true;
            for (const id of ["first", "second", "third"]) {
                registry.register(id, new MockChannel(), {
                    push: async () => {},
                    close: async () => {
                        calls.push(id);
                        if (id !== "second" && failClose) throw failure;
                    },
                });
                registry.trackWorkspace(id, `im://${id}/u1/c1`);
            }

            const error = await registry.stopAll().catch((error: unknown) => error);
            assert.deepEqual(calls, ["first", "second", "third"]);
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [failure, failure]);
            assert.deepEqual(registry.startedIds(), ["first", "third"]);
            assert.deepEqual(registry.workspacesForChannel("first"), ["im://first/u1/c1"]);
            assert.deepEqual(registry.workspacesForChannel("second"), []);

            failClose = false;
            await registry.stopAll();
            assert.deepEqual(calls, ["first", "second", "third", "first", "third"]);
            assert.deepEqual(registry.startedIds(), []);
            assert.deepEqual(registry.workspacesForChannel("first"), []);
            assert.deepEqual(registry.workspacesForChannel("third"), []);
            await registry.stopAll();
            assert.equal(calls.length, 5);
        });

        it("validateChannelInstanceId rejects invalid channelIds", () => {
            assert.equal(
                validateChannelInstanceId({
                    channelId: "ok-1",
                    manifest: mockManifest,
                    config: {},
                }),
                undefined,
            );
            assert.match(
                validateChannelInstanceId({
                    channelId: "Bad/ID",
                    manifest: mockManifest,
                    config: {},
                }) ?? "",
                /invalid channelId/,
            );
            assert.match(
                validateChannelInstanceId({ channelId: "", manifest: mockManifest, config: {} }) ??
                    "",
                /invalid channelId/,
            );
        });
    });
});

describe("channelReply", () => {
    function eventFrame(message: unknown, type = "message_end"): ServerPush {
        return {
            method: PushMethods.Event,
            workspace: "im://wechat/u1/u1",
            session: "s1",
            params: { event: { type, message } },
        } as unknown as ServerPush;
    }

    describe("extractReplyText", () => {
        it("returns assistant text blocks joined", () => {
            const frame = eventFrame({
                role: "assistant",
                content: [
                    { type: "text", text: "Hello " },
                    { type: "text", text: "world" },
                ],
            });
            assert.equal(extractReplyText(frame), "Hello world");
        });

        it("returns undefined when the assistant content is not a block array", () => {
            // pi-ai 0.83+ always emits AssistantMessage.content as ProtocolContentBlock[].
            // A non-array (e.g. a bare string from an older adapter or a stray null)
            // is treated as "unknown shape" and skipped — no text reaches the peer.
            assert.equal(
                extractReplyText(eventFrame({ role: "assistant", content: "hi" })),
                undefined,
            );
            assert.equal(
                extractReplyText(eventFrame({ role: "assistant", content: null })),
                undefined,
            );
        });

        it("drops thinking blocks", () => {
            const frame = eventFrame({
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "internal reasoning" },
                    { type: "text", text: "answer" },
                ],
            });
            assert.equal(extractReplyText(frame), "answer");
        });

        it("drops toolCall blocks", () => {
            const frame = eventFrame({
                role: "assistant",
                content: [
                    { type: "toolCall", id: "t1", name: "read", arguments: {} },
                    { type: "text", text: "done" },
                ],
            });
            assert.equal(extractReplyText(frame), "done");
        });

        it("returns undefined when only non-text blocks are present", () => {
            const frame = eventFrame({
                role: "assistant",
                content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
            });
            assert.equal(extractReplyText(frame), undefined);
        });

        it("ignores user messages", () => {
            const frame = eventFrame({
                role: "user",
                content: [{ type: "text", text: "my question" }],
            });
            assert.equal(extractReplyText(frame), undefined);
        });

        it("ignores non-message_end events", () => {
            const frame = eventFrame(
                { role: "assistant", content: [{ type: "text", text: "partial" }] },
                "message_start",
            );
            assert.equal(extractReplyText(frame), undefined);
        });

        it("ignores non-session.event push methods", () => {
            const frame = {
                method: PushMethods.ToolCallStart,
                workspace: "im://wechat/u1/u1",
                session: "s1",
                params: {
                    event: { type: "message_end", message: { role: "assistant", content: "x" } },
                },
            } as unknown as ServerPush;
            assert.equal(extractReplyText(frame), undefined);
        });

        it("returns undefined for whitespace-only text", () => {
            assert.equal(
                extractReplyText(eventFrame({ role: "assistant", content: "   " })),
                undefined,
            );
        });

        it("returns the text of an im.tools_enabled frame", () => {
            const frame = {
                method: PushMethods.ImToolsEnabled,
                workspace: "im://wechat/u1/u1",
                session: undefined,
                params: { text: "此对话已启用本地工具。" },
            } as unknown as ServerPush;
            assert.equal(extractReplyText(frame), "此对话已启用本地工具。");
        });

        it("returns undefined for an im.tools_enabled frame without text", () => {
            const frame = {
                method: PushMethods.ImToolsEnabled,
                workspace: "im://wechat/u1/u1",
                session: undefined,
                params: { text: "   " },
            } as unknown as ServerPush;
            assert.equal(extractReplyText(frame), undefined);
        });
    });

    describe("interruptNoticeText", () => {
        it("returns a short, actionable notice", () => {
            const text = interruptNoticeText();
            assert.ok(text.length > 0 && text.length <= 300);
            assert.match(text, /policy change/i);
        });
    });

    describe("chunkText", () => {
        it("returns a single chunk when under the cap", () => {
            assert.deepEqual(chunkText("short", 100), ["short"]);
        });

        it("splits on paragraph boundaries first", () => {
            const text = `${"a".repeat(30)}\n\n${"b".repeat(30)}`;
            const chunks = chunkText(text, 40);
            assert.deepEqual(chunks, ["a".repeat(30), "b".repeat(30)]);
        });

        it("splits on a space when no newline fits", () => {
            const chunks = chunkText(`${"a".repeat(20)} ${"b".repeat(20)}`, 25);
            assert.deepEqual(chunks, ["a".repeat(20), "b".repeat(20)]);
        });

        it("hard-splits a token longer than the cap rather than dropping it", () => {
            const chunks = chunkText("x".repeat(25), 10);
            assert.deepEqual(chunks, ["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
        });

        it("never emits a chunk over the cap", () => {
            const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
            for (const chunk of chunkText(text, 40)) {
                assert.ok(chunk.length <= 40, `chunk too long: ${chunk.length}`);
            }
        });

        it("preserves all content across chunks", () => {
            const text = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
            const joined = chunkText(text, 25).join(" ");
            assert.equal(joined, text);
        });
    });

    it("relays the localized command-approval notice and drops frames without one", () => {
        const frame = {
            method: PushMethods.CommandPermissionRequested,
            workspace: "im://wechat/u1/u1",
            session: "s1",
            params: {
                requestId: "r1",
                command: "rm -rf build",
                text: "Approval required. Session: s1",
            },
        } as unknown as ServerPush;
        assert.equal(extractReplyText(frame), "Approval required. Session: s1");
        assert.equal(
            extractReplyText({ ...frame, params: { requestId: "r1", command: "rm -rf build" } }),
            undefined,
        );
        assert.equal(
            extractReplyText({
                ...frame,
                method: PushMethods.CommandPermissionResolved,
                params: {
                    requestId: "r1",
                    approved: false,
                    denialReason: "timeout",
                    text: " Timed out. ",
                },
            }),
            "Timed out.",
        );
    });
});

describe("ingress", () => {
    const WORKSPACE = "im://mock-1/u1/c1";
    const SESSION_ID = "sess-1";

    interface RecordedCall {
        method: string;
        commandId: string | undefined;
    }

    let home: string;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), "taco-ingress-"));
    });

    afterEach(() => {
        fs.rmSync(home, { recursive: true, force: true });
    });

    function makeLogger(): Logger {
        const log: Logger = {
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
            child: () => log,
        };
        return log;
    }

    function makeCtx(
        respond: (req: RpcCall, calls: RecordedCall[]) => CommandResponse,
        submitInbound?: InboundDispatch["submit"],
    ): {
        ctx: DefaultChannelContext;
        calls: RecordedCall[];
        inbox: InboxStore;
        dispatch: InboundDispatch;
    } {
        const calls: RecordedCall[] = [];
        const hook = {
            dispatchRpc: async (req: RpcCall): Promise<CommandResponse> => {
                calls.push({ method: req.method, commandId: req.commandId });
                return respond(req, calls);
            },
        } as unknown as ServerRpcSurface;
        const router = {
            route: async () => ({ workspace: WORKSPACE, sessionId: SESSION_ID }),
        } as unknown as ConversationRouter;
        const store: ChannelConfigStore = {
            get: () => undefined,
            set: async () => {},
            clear: async () => {},
        };
        const inbox = new InboxStore(path.join(home, "inbox"));
        const dispatch = stubInboundDispatch(hook);
        const ctx = new DefaultChannelContext(
            "mock-1",
            hook,
            router,
            store,
            makeLogger(),
            inbox,
            () => "bind-1",
            submitInbound ?? dispatch.submit,
        );
        return { ctx, calls, inbox, dispatch };
    }

    function submit(ctx: DefaultChannelContext, platformMessageId = "msg-1") {
        return ctx.ingress.submit({
            channelId: "mock-1",
            peerId: "u1",
            chatId: "c1",
            platformMessageId,
            text: "hello",
        });
    }

    const ok = (id: RpcId, result: unknown = {}): CommandResponse => ({ id, ok: true, result });

    it("hands the frozen batch to submitInbound and dispatches the prompt once", async () => {
        const { ctx, calls, inbox, dispatch } = makeCtx((req) => ok(req.id));
        const res = await submit(ctx);
        assert.equal(res.sessionId, SESSION_ID);
        assert.equal(dispatch.delivered.length, 1);
        const delivery = dispatch.delivered[0];
        assert.equal(delivery?.message.text, "hello");
        assert.equal(delivery?.batch.memberReceiptIds.length, 1);
        assert.deepEqual(
            calls.map((c) => c.method),
            ["session.prompt"],
        );
        assert.equal((await inbox.list())[0]?.status, "completed");
    });

    it("never dispatches a prompt itself — the delivery belongs to submitInbound", async () => {
        const { ctx, calls } = makeCtx(
            (req) => ok(req.id),
            async (_message, target) => ({
                sessionId: target.sessionId,
            }),
        );
        await submit(ctx);
        assert.deepEqual(
            calls.map((c) => c.method),
            [],
        );
    });

    it("records a failed delivery on the receipt", async () => {
        const { ctx, inbox } = makeCtx(
            (req) => ok(req.id),
            async (_message, target) => ({
                sessionId: target.sessionId,
                failed: true,
            }),
        );
        await submit(ctx);
        assert.equal((await inbox.list())[0]?.status, "failed");
    });
});

describe("clientSinkFanout", () => {
    const mockChannelConfig: ChannelConfig = {
        channelId: "mock-1",
        manifest: mockChannelManifest,
        config: {},
    };

    useTempTacoHome("client-sink");
    stubModelFetch();

    describe("ClientSinkRegistry", () => {
        it("add/remove/fanout", () => {
            const r = new ClientSinkRegistry();
            assert.equal(r.size(), 0);
            const t1 = new InMemoryTransport();
            const t2 = new InMemoryTransport();
            r.add(t1);
            r.add(t2);
            assert.equal(r.size(), 2);
            r.add(t1); // idempotent
            assert.equal(r.size(), 2);

            const frame: ServerFrame = {
                jsonrpc: "2.0",
                method: "session.turn.started",
                workspace: asWorkspaceId("im://ch/u/c"),
                session: asSessionId("s"),
                sessionKind: "main",
                params: {},
                seq: 1,
            } as ServerFrame;
            r.fanout(frame);
            assert.equal(t1.sent.length, 1);
            assert.equal(t2.sent.length, 1);
            assert.equal(t1.sent[0], frame);

            r.remove(t1);
            assert.equal(r.size(), 1);
            r.remove(t1); // idempotent
            r.fanout(frame);
            assert.equal(t1.sent.length, 1, "removed sink must not receive further frames");
            assert.equal(t2.sent.length, 2);
        });

        it("isolates failures — one sink rejecting does not break others", async () => {
            const r = new ClientSinkRegistry();
            const ok = new InMemoryTransport();
            const broken: Transport = {
                async open(): Promise<void> {},
                async close(): Promise<void> {},
                async send(): Promise<void> {
                    throw new Error("sink offline");
                },
                onRequest(): void {},
            };
            r.add(broken);
            r.add(ok);

            // fanout must not throw — the broken sink's rejection is swallowed.
            const frame: ServerFrame = {} as ServerFrame;
            r.fanout(frame);

            // Give the rejected send() a microtask to surface. ok must still
            // have received the frame; an unhandled rejection from broken
            // would have crashed the host on Node's unhandledRejection hook.
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(ok.sent.length, 1);
        });
    });

    function waitForFrame(
        transport: InMemoryTransport,
        predicate: (frame: ServerFrame) => boolean,
    ): Promise<ServerFrame> {
        return transport.waitForFrame(predicate);
    }

    async function startOwnerWithSink(t: TestContext) {
        const sinkRegistry = new ClientSinkRegistry();
        const owner = new SidecarServer({
            providerKeyStore: new ProviderKeyStore({}),
            clientSinkRegistry: sinkRegistry,
        });
        const ownerTransport = new InMemoryTransport();
        const clientTransport = new InMemoryTransport();
        const connection = new ConnectionServer(owner, clientTransport, sinkRegistry);
        t.after(async () => {
            await connection.stop();
            await owner.stop();
        });
        await owner.start(ownerTransport, [mockChannelConfig]);
        await connection.start();
        clientTransport.simulateRequest(
            JSON.stringify({
                jsonrpc: "2.0",
                id: "init-client",
                method: "initialize",
                params: { protocolVersion: SIDECAR_PROTOCOL_VERSION, clientCapabilities: {} },
            }),
        );
        const response = await waitForFrame(
            clientTransport,
            (frame) => !("method" in frame) && "id" in frame && frame.id === "init-client",
        );
        assert.ok(asCommandResponse(response as RpcResponse).ok, JSON.stringify(response));
        return { owner, ownerTransport, connection, clientTransport, sinkRegistry };
    }

    describe("client-sink fan-out", () => {
        it("host im:// push reaches an initialized desktop transport", async (t) => {
            const { owner, clientTransport } = await startOwnerWithSink(t);
            const { sessionId } = await owner.buildChannelContext("mock-1").ingress.submit({
                channelId: "mock-1",
                peerId: "u1",
                chatId: "c1",
                platformMessageId: "msg-1",
                text: "hello",
            });
            const frame = await waitForFrame(
                clientTransport,
                (frame) =>
                    "method" in frame &&
                    frame.workspace === "im://mock-1/u1/c1" &&
                    frame.session === sessionId,
            );
            assert.ok("method" in frame);
        });

        it("disconnecting a desktop stops delivery while the host still emits IM pushes", async (t) => {
            const { owner, ownerTransport, connection, clientTransport, sinkRegistry } =
                await startOwnerWithSink(t);
            const before = clientTransport.sent.length;
            const connectedSinks = sinkRegistry.size();
            await connection.stop();
            assert.equal(sinkRegistry.size(), connectedSinks - 1);

            const { sessionId } = await owner.buildChannelContext("mock-1").ingress.submit({
                channelId: "mock-1",
                peerId: "u2",
                chatId: "c2",
                platformMessageId: "msg-after-disconnect",
                text: "still here",
            });
            // The owner's transport proves that a real push was emitted after disconnect.
            await waitForFrame(
                ownerTransport,
                (frame) =>
                    "method" in frame &&
                    frame.workspace === "im://mock-1/u2/c2" &&
                    frame.session === sessionId,
            );
            assert.equal(
                clientTransport.sent.length,
                before,
                "disconnected transport must not receive further frames",
            );
        });
    });
});
