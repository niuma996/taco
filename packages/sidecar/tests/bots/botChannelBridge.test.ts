import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type BotProfile, createRpcRequest, type ImRoute, RPC } from "@taco-ai/protocol";
import {
    BotChannelBindingStore,
    BotChannelBridge,
    buildBotInboundPrompt,
    isChannelRouteAllowed,
    makeImBridgeSessionId,
} from "../../src/bots/botChannelBridge.ts";
import { botConfigPath } from "../../src/bots/botPaths.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import {
    currentBotTurnGovernance,
    resolveGovernanceForOrigin,
} from "../../src/bots/botTurnContext.ts";
import type { ConversationRouter } from "../../src/channels/conversationRouter.ts";
import { DefaultChannelContext } from "../../src/channels/ingress.ts";
import type { ChannelConfigStore } from "../../src/channels/types.ts";
import { InboxStore } from "../../src/inbox/inboxStore.ts";
import { createLogger } from "../../src/lib/logger.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import type { ServerRpcSurface } from "../../src/runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../../src/runtime/workspace.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { createBotClusterTools } from "../../src/tools/botClusterTools.ts";
import type { QueueInboundWork } from "../../src/work/workService.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
    return {
        id: "support",
        name: "Support Bot",
        handle: "support",
        description: "Handles customer inquiries",
        toolsPolicy: {
            fsTools: "allow",
            shell: "allow",
            subagents: "allow",
            unattendedPolicy: "read-only",
        },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    };
}

describe("BotChannelBindingStore", () => {
    it("resolves exact chatId over channel-wide default, reads live from disk, and prunes deleted targets", async () => {
        const home = makeTempDir("taco-bcb-");
        const storeA = new BotChannelBindingStore(home);
        const storeB = new BotChannelBindingStore(home);

        const channelWide = await storeA.set({
            channelId: "wecom",
            target: { kind: "bot", botId: "support" },
            enabled: true,
        });
        const chatSpecific = await storeA.set({
            channelId: "wecom",
            chatId: "vip-room",
            target: { kind: "group", groupId: "squad" },
            enabled: true,
        });

        // Live uncached reads across store instances.
        assert.equal(storeB.resolve("wecom", "random-chat")?.id, channelWide.id);
        assert.equal(storeB.resolve("wecom", "vip-room")?.id, chatSpecific.id);
        assert.equal(storeB.resolve("wechat", "any"), undefined);

        // Upsert replaces in place rather than duplicating.
        const replaced = await storeA.set({
            channelId: "wecom",
            target: { kind: "bot", botId: "coder" },
            enabled: true,
        });
        assert.equal(replaced.id, channelWide.id);
        assert.equal(storeB.list("wecom").length, 2);

        // Prune removes dangling bindings.
        assert.deepEqual(await storeA.pruneBot("coder"), [channelWide.id]);
        assert.deepEqual(await storeA.pruneGroup("squad"), [chatSpecific.id]);
        assert.deepEqual(storeB.list(), []);
    });
});

describe("BotChannelBridge inbound & outbound", () => {
    it("enqueues bot-bound inbound messages with media into Work queue and serializes session init", async () => {
        const home = makeTempDir("taco-bridge-work-");
        const store = new BotChannelBindingStore(home);
        await store.set({
            channelId: "wecom",
            target: { kind: "bot", botId: "support" },
            enabled: true,
        });

        const enqueued: QueueInboundWork[] = [];
        const createdSessions: string[] = [];
        const existingSessions = new Set<string>();

        const bridge = new BotChannelBridge({
            store,
            getBotProfile: (id) => (id === "support" ? makeBot() : undefined),
            groupExists: () => false,
            ensureWorkspace: async () =>
                ({
                    listSessions: async () => [...existingSessions].map((id) => ({ id })),
                    createSession: async (sid: string) => {
                        await new Promise((r) => setTimeout(r, 10));
                        createdSessions.push(sid);
                        existingSessions.add(sid);
                    },
                    setPlaceholderTitle: async () => undefined,
                    attach: async () => {
                        throw new Error("should enqueue via Work instead of blocking prompt()");
                    },
                }) as unknown as WorkspaceRuntime,
            sendGroupMessage: async () => undefined,
            enqueueInboundWork: async (req) => {
                enqueued.push(req);
                return { queueId: `q-${enqueued.length}` };
            },
            channels: {
                sendText: async () => ({ kind: "confirmed" }),
                maxMessageLength: () => 4000,
                startedIds: () => ["wecom"],
                getDeliveryBinding: () => "bind-1",
            },
            emitBindingsUpdated: () => undefined,
        });

        const msgA = {
            channelId: "wecom",
            peerId: "user-42",
            chatId: "chat-99",
            platformMessageId: "m1",
            kind: "media" as const,
            text: "Check screenshot",
            media: [
                {
                    kind: "image" as const,
                    name: "shot.png",
                    source: { kind: "base64" as const, data: "aGVsbG8=", mimeType: "image/png" },
                },
            ],
            bindingId: "bind-1",
        };
        const msgB = { ...msgA, platformMessageId: "m2", text: "Second message" };

        const [resA, resB] = await Promise.all([
            bridge.handleInbound(msgA, { batchId: "b1", memberReceiptIds: ["r1"] }),
            bridge.handleInbound(msgB, { batchId: "b2", memberReceiptIds: ["r2"] }),
        ]);

        const expectedSid = makeImBridgeSessionId({
            channelId: "wecom",
            peerId: "user-42",
            chatId: "chat-99",
        });
        assert.deepEqual(resA, { sessionId: expectedSid });
        assert.deepEqual(resB, { sessionId: expectedSid });
        // Concurrent first-time arrivals create the isolated bot session exactly once.
        assert.deepEqual(createdSessions, [expectedSid]);
        assert.equal(enqueued.length, 2);
        assert.equal(enqueued[0]?.workspace, "bot://support");
        assert.equal(enqueued[0]?.sessionId, expectedSid);
        assert.equal(enqueued[0]?.media?.length, 1);
        const inboundText = enqueued[0]?.text ?? "";
        assert.match(inboundText, /<im_bridge_inbound>/);
        assert.match(inboundText, /untrusted input/i);
        assert.match(inboundText, /read-only/i);
        assert.match(inboundText, /<associated_workspaces>/);
        assert.ok(!inboundText.includes("askUser"), "must not inject askUser prohibition");
        assert.equal(enqueued[0]?.deliveryTarget.bindingId, "bind-1");
    });

    it("resolves governance dynamically in buildBotInboundPrompt and resolveGovernanceForOrigin", () => {
        const message = {
            channelId: "wecom",
            peerId: "user-1",
            chatId: "chat-1",
            platformMessageId: "m1",
            kind: "text" as const,
            text: "hi",
        };
        const readOnlyPrompt = buildBotInboundPrompt(message, "hi", {
            botProfile: makeBot({
                toolsPolicy: {
                    fsTools: "read-only",
                    shell: "deny",
                    subagents: "deny",
                    unattendedPolicy: "read-only",
                },
            }),
            workTracked: true,
        });
        assert.match(readOnlyPrompt, /read-only/i);
        assert.match(readOnlyPrompt, /untrusted input/i);
        assert.match(readOnlyPrompt, /short `name`/);
        assert.ok(!readOnlyPrompt.includes("askUser"));

        const deniedPrompt = buildBotInboundPrompt(message, "hi", {
            botProfile: makeBot({
                toolsPolicy: {
                    fsTools: "deny",
                    shell: "deny",
                    subagents: "deny",
                    unattendedPolicy: "read-only",
                },
            }),
            workTracked: true,
        });
        assert.match(deniedPrompt, /short names only/i);
        assert.ok(!deniedPrompt.includes("full `path` values"));

        // Configured policy applies uniformly outside desktop DMs, including im-bridge and bot-dm.
        const allowBot = makeBot({
            toolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                unattendedPolicy: "allow-scoped",
            },
        });
        assert.equal(
            resolveGovernanceForOrigin("im-bridge", allowBot, { workTracked: true }).mode,
            "allow-scoped",
        );
        assert.equal(
            resolveGovernanceForOrigin("delegation", allowBot, { workTracked: true }).mode,
            "allow-scoped",
        );
        assert.equal(
            resolveGovernanceForOrigin("bot-dm", allowBot, { workTracked: true }).mode,
            "allow-scoped",
        );
        assert.equal(
            resolveGovernanceForOrigin("desktop-dm", allowBot, { workTracked: false }).mode,
            "interactive",
        );
        const allowScopedPrompt = buildBotInboundPrompt(message, "hi", {
            botProfile: allowBot,
            workTracked: true,
        });
        assert.doesNotMatch(allowScopedPrompt, /read-only/i);
        assert.match(allowScopedPrompt, /untrusted input/i);
        assert.match(allowScopedPrompt, /full `path` values/);
    });

    it("prevents ghost im:// sessions in InboxIngress when a channel is bound to a bot", async () => {
        const home = makeTempDir("taco-bridge-noghost-");
        const store = new BotChannelBindingStore(home);
        await store.set({
            channelId: "wecom",
            target: { kind: "bot", botId: "support" },
            enabled: true,
        });

        let routerCalled = false;
        const observedTargets: Array<{ workspace: string; sessionId: string }> = [];

        const bridge = new BotChannelBridge({
            store,
            getBotProfile: (id) => (id === "support" ? makeBot() : undefined),
            groupExists: () => false,
            ensureWorkspace: async () =>
                ({
                    listSessions: async () => [],
                    createSession: async () => undefined,
                    setPlaceholderTitle: async () => undefined,
                }) as unknown as WorkspaceRuntime,
            sendGroupMessage: async () => undefined,
            enqueueInboundWork: async () => ({ queueId: "q-1" }),
            channels: {
                sendText: async () => ({ kind: "confirmed" }),
                maxMessageLength: () => 4000,
                startedIds: () => ["wecom"],
            },
            emitBindingsUpdated: () => undefined,
        });

        const inbox = new InboxStore(join(home, "inbox"));
        const routerStub = {
            route: async () => {
                routerCalled = true;
                return { workspace: "im://wecom/u1/c1", sessionId: "ghost-im-session" };
            },
        } as unknown as ConversationRouter;
        const configStub = {
            getDeliveryBinding: () => "bind-1",
        } as unknown as ChannelConfigStore;

        const ctx = new DefaultChannelContext(
            "wecom",
            {} as ServerRpcSurface,
            routerStub,
            configStub,
            createLogger("test:channel"),
            inbox,
            () => "bind-1",
            async (message, target, batch) => {
                observedTargets.push(target);
                const handled = await bridge.handleInbound(message, batch);
                assert.ok(handled);
                return handled;
            },
            (message) => bridge.resolveInboundRoute(message),
        );

        await ctx.ingress.submit({
            channelId: "wecom",
            peerId: "u1",
            chatId: "c1",
            platformMessageId: "pm-1",
            kind: "text",
            text: "Hello bot",
            bindingId: "bind-1",
        });

        assert.equal(routerCalled, false);
        assert.equal(observedTargets.length, 1);
        assert.equal(observedTargets[0]?.workspace, "bot://support");
        assert.equal(
            observedTargets[0]?.sessionId,
            makeImBridgeSessionId({ channelId: "wecom", peerId: "u1", chatId: "c1" }),
        );
    });

    it("surfaces delivery failure in direct fallback mode and runs under im-bridge governance", async () => {
        const home = makeTempDir("taco-bridge-direct-");
        const store = new BotChannelBindingStore(home);
        await store.set({
            channelId: "wecom",
            target: { kind: "bot", botId: "support" },
            enabled: true,
        });

        let observedOrigin: string | undefined;
        let nextResult: { kind: "confirmed" } | { kind: "permanentFailure"; code: string } = {
            kind: "confirmed",
        };
        const sentTexts: Array<{ route: ImRoute; text: string; bindingId?: string }> = [];

        const bridge = new BotChannelBridge({
            store,
            getBotProfile: (id) => (id === "support" ? makeBot() : undefined),
            groupExists: () => false,
            ensureWorkspace: async () =>
                ({
                    listSessions: async () => [],
                    createSession: async () => undefined,
                    setPlaceholderTitle: async () => undefined,
                    attach: async () => ({
                        prompt: async () => {
                            observedOrigin = currentBotTurnGovernance()?.origin;
                            return {
                                role: "assistant",
                                content: [{ type: "text", text: "Hello from Support Bot!" }],
                            };
                        },
                    }),
                }) as unknown as WorkspaceRuntime,
            sendGroupMessage: async () => undefined,
            channels: {
                sendText: async (_ch, route, text, expected) => {
                    sentTexts.push({ route, text, bindingId: expected?.bindingId });
                    return nextResult;
                },
                maxMessageLength: () => 4000,
                startedIds: () => ["wecom"],
                getDeliveryBinding: () => "bind-1",
            },
            emitBindingsUpdated: () => undefined,
        });

        const okRes = await bridge.handleInbound({
            channelId: "wecom",
            peerId: "user-42",
            chatId: "chat-99",
            platformMessageId: "m1",
            kind: "text",
            text: "Need help",
            bindingId: "bind-1",
        });
        assert.equal(observedOrigin, "im-bridge");
        assert.equal(okRes?.failed, undefined);
        assert.equal(sentTexts.length, 1);

        nextResult = { kind: "permanentFailure", code: "rate_limited" };
        const failedRes = await bridge.handleInbound({
            channelId: "wecom",
            peerId: "user-42",
            chatId: "chat-99",
            platformMessageId: "m2",
            kind: "text",
            text: "Retry",
            bindingId: "bind-1",
        });
        assert.equal(failedRes?.failed, true);
    });

    it("mirrors only causally IM-triggered bot replies in bound groups and stages inbound media", async () => {
        const home = makeTempDir("taco-bridge-group-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = home;
        try {
            const store = new BotChannelBindingStore(home);
            await store.set({
                channelId: "wecom",
                target: { kind: "group", groupId: "ops-squad" },
                enabled: true,
            });

            const postedToGroup: Array<{
                groupId: string;
                text: string;
                attachments?: string[];
                causalTag?: string;
            }> = [];
            const sentToIm: Array<{ chatId: string; text: string }> = [];

            const bridge = new BotChannelBridge({
                store,
                getBotProfile: () => undefined,
                groupExists: (id) => id === "ops-squad",
                ensureWorkspace: async () => {
                    throw new Error("should not ensure single bot workspace");
                },
                sendGroupMessage: async (p) => {
                    postedToGroup.push(p);
                },
                channels: {
                    sendText: async (_ch, route, text) => {
                        sentToIm.push({ chatId: route.chatId, text });
                        return { kind: "confirmed" };
                    },
                    maxMessageLength: () => 4000,
                    startedIds: () => ["wecom"],
                },
                emitBindingsUpdated: () => undefined,
            });

            await bridge.handleInbound({
                channelId: "wecom",
                peerId: "alice",
                chatId: "room-a",
                platformMessageId: "m1",
                kind: "media",
                text: "Deploy status?",
                media: [
                    {
                        kind: "image",
                        name: "err.png",
                        source: {
                            kind: "base64",
                            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                            mimeType: "image/png",
                        },
                    },
                ],
                bindingId: "b1",
            });
            await bridge.handleInbound({
                channelId: "wecom",
                peerId: "bob",
                chatId: "room-b",
                platformMessageId: "m2",
                kind: "text",
                text: "Metrics?",
                bindingId: "b1",
            });

            assert.equal(postedToGroup.length, 2);
            assert.match(postedToGroup[0]?.text ?? "", /\[IM wecom · alice\] Deploy status\?/);
            assert.equal(postedToGroup[0]?.attachments?.length, 1);
            const tagA = postedToGroup[0]?.causalTag;
            const tagB = postedToGroup[1]?.causalTag;
            assert.ok(tagA && tagB && tagA !== tagB);

            // Desktop-initiated bot reply (no causalTag) must NOT leak to IM.
            bridge.onGroupMessagePublished("ops-squad", {
                msgId: "gm-desktop",
                groupId: "ops-squad",
                sender: { kind: "bot", id: "support", name: "Support Bot", handle: "support" },
                content: "Private desktop discussion",
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: 1,
            });
            // User echo WITH causalTag must NOT loop back.
            bridge.onGroupMessagePublished(
                "ops-squad",
                {
                    msgId: "gm-user",
                    groupId: "ops-squad",
                    sender: { kind: "user", id: "user", name: "User" },
                    content: "Deploy status?",
                    mentions: { all: false, botIds: [] },
                    relayDepth: 0,
                    createdAt: 1,
                },
                tagA,
            );
            await bridge.flushMirrors();
            assert.equal(sentToIm.length, 0);

            // Replies carrying tagA / tagB mirror back to their exact originating chats, including relays.
            bridge.onGroupMessagePublished(
                "ops-squad",
                {
                    msgId: "gm-reply-a",
                    groupId: "ops-squad",
                    sender: { kind: "bot", id: "support", name: "Support Bot", handle: "support" },
                    content: "All green!",
                    mentions: { all: false, botIds: [] },
                    relayDepth: 1,
                    createdAt: 2,
                },
                tagA,
            );
            bridge.onGroupMessagePublished(
                "ops-squad",
                {
                    msgId: "gm-reply-b",
                    groupId: "ops-squad",
                    sender: { kind: "bot", id: "coder", name: "Coder Bot", handle: "coder" },
                    content: "Latency 12ms",
                    mentions: { all: false, botIds: [] },
                    relayDepth: 0,
                    createdAt: 3,
                },
                tagB,
            );
            await bridge.flushMirrors();
            assert.deepEqual(sentToIm, [
                { chatId: "room-a", text: "【Support Bot】\nAll green!" },
                { chatId: "room-b", text: "【Coder Bot】\nLatency 12ms" },
            ]);
        } finally {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });

    it("enforces outbound allowlist, filters routes by started channels, and gates tools", async () => {
        const home = makeTempDir("taco-bridge-out-");
        const store = new BotChannelBindingStore(home);
        const sent: string[] = [];
        let bot = makeBot();

        const bridge = new BotChannelBridge({
            store,
            getBotProfile: () => bot,
            groupExists: () => false,
            ensureWorkspace: async () => {
                throw new Error("unused");
            },
            sendGroupMessage: async () => undefined,
            channels: {
                sendText: async (_ch, _route, text) => {
                    sent.push(text);
                    return { kind: "confirmed" };
                },
                maxMessageLength: () => 4000,
                startedIds: () => ["wecom"],
                getDeliveryBinding: () => "bind-ok",
            },
            listKnownConversations: () => [
                {
                    channelId: "wecom",
                    peerId: "u1",
                    chatId: "c1",
                    sessionId: "s1",
                    chatType: "group",
                    lastUsedAt: 1,
                },
                {
                    channelId: "wechat",
                    peerId: "u2",
                    chatId: "c2",
                    sessionId: "s2",
                    chatType: "group",
                    lastUsedAt: 2,
                },
            ],
            emitBindingsUpdated: () => undefined,
        });

        // Default deny: outbound rejected and tools omitted.
        assert.equal(
            isChannelRouteAllowed(bot.toolsPolicy.channels, {
                channelId: "wecom",
                peerId: "u1",
                chatId: "c1",
            }),
            false,
        );
        await assert.rejects(
            () =>
                bridge.sendOutboundFromBot("support", {
                    channelId: "wecom",
                    peerId: "u1",
                    chatId: "c1",
                    text: "ping",
                }),
            /not permitted/,
        );

        const baseStub = {
            selfBotId: "support",
            listPeers: () => ({ bots: [], groups: [] }),
            sendDirectMessage: async () => ({ delivered: true, sessionId: "s" }),
            sendToGroup: async () => ({ msgId: "m", groupId: "g" }),
            readGroupHistory: () => ({ groupId: "g", messages: [], hasMore: false }),
            updateSelf: async () => ({
                id: "support",
                name: "Support Bot",
                handle: "support",
                description: "",
                updatedAt: 1,
            }),
            isChannelOutboundAllowed: () => bot.toolsPolicy.channels?.mode === "allowlist",
            listAllowedChannelTargets: () => bridge.listAllowedChannelTargets("support"),
            sendToChannel: (p: {
                channelId: string;
                peerId: string;
                chatId: string;
                text: string;
            }) => bridge.sendOutboundFromBot("support", p),
        };
        assert.equal(
            createBotClusterTools(baseStub).some((t) => t.name === "botSendToChannel"),
            false,
        );

        // Allowlist includes started "wecom" + stopped "wechat" route: only started channels/routes are listed.
        bot = makeBot({
            toolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                channels: {
                    mode: "allowlist",
                    allowedChannels: ["wecom", "wechat"],
                    allowedRoutes: [
                        { channelId: "wechat", peerId: "u9", chatId: "c9" },
                        { channelId: "wecom", peerId: "u8", chatId: "c8" },
                    ],
                },
            },
        });
        assert.equal(
            createBotClusterTools(baseStub).some((t) => t.name === "botSendToChannel"),
            true,
        );
        const targets = bridge.listAllowedChannelTargets("support");
        assert.deepEqual(targets.allowedChannels, ["wecom"]);
        assert.deepEqual(
            targets.routes.map((r) => `${r.channelId}/${r.chatId}`),
            ["wecom/c8", "wecom/c1"],
        );

        const sendRes = await bridge.sendOutboundFromBot("support", {
            channelId: "wecom",
            peerId: "u1",
            chatId: "c1",
            text: "Release completed!",
        });
        assert.equal(sendRes.delivered, true);
        assert.deepEqual(sent, ["Release completed!"]);
    });

    it("preserves allowedRoutes on partial channels update, dedupes routes, and rejects malformed bot.json", async () => {
        const home = makeTempDir("taco-store-channels-");
        const store = new BotStore({ home });
        const created = await store.create({
            name: "Notifier",
            toolsPolicy: {
                channels: {
                    mode: "allowlist",
                    allowedChannels: ["wecom"],
                    allowedRoutes: [
                        { channelId: " wecom ", peerId: " u1 ", chatId: " c1 " },
                        { channelId: "wecom", peerId: "u1", chatId: "c1" },
                    ],
                },
            },
        });
        assert.deepEqual(created.bot.toolsPolicy.channels, {
            mode: "allowlist",
            allowedChannels: ["wecom"],
            allowedRoutes: [{ channelId: "wecom", peerId: "u1", chatId: "c1" }],
        });

        // Desktop modal updating allowedChannels without passing allowedRoutes preserves existing routes.
        const updated = await store.update({
            botId: created.bot.id,
            toolsPolicy: {
                channels: {
                    mode: "allowlist",
                    allowedChannels: ["wecom", "feishu"],
                },
            },
        });
        assert.deepEqual(updated.bot.toolsPolicy.channels, {
            mode: "allowlist",
            allowedChannels: ["wecom", "feishu"],
            allowedRoutes: [{ channelId: "wecom", peerId: "u1", chatId: "c1" }],
        });

        // Malformed bot.json with non-array allowedChannels is rejected instead of allowing substring match.
        writeFileSync(
            botConfigPath(created.bot.id, home),
            JSON.stringify({
                ...updated.bot,
                toolsPolicy: {
                    ...updated.bot.toolsPolicy,
                    channels: { mode: "allowlist", allowedChannels: "wecom" },
                },
            }),
        );
        assert.equal(store.getProfileSync(created.bot.id), undefined);
    });

    it("supports botChannels.* CRUD and toolsPolicy.channels persistence over SidecarServer RPC", async () => {
        const home = makeTempDir("taco-rpc-channels-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = home;
        const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        try {
            const botRes = await server.dispatchRpc(
                createRpcRequest("1", RPC.botsCreate, {
                    name: "Bridge Bot",
                    toolsPolicy: {
                        channels: { mode: "allowlist", allowedChannels: ["wecom"] },
                    },
                }),
            );
            assert.equal(botRes.ok, true);
            if (!botRes.ok) return;
            const bot = (botRes.result as { bot: BotProfile }).bot;
            assert.deepEqual(bot.toolsPolicy.channels, {
                mode: "allowlist",
                allowedChannels: ["wecom"],
            });

            const setRes = await server.dispatchRpc(
                createRpcRequest("2", RPC.botChannelsSetBinding, {
                    channelId: "wecom",
                    target: { kind: "bot", botId: bot.id },
                    enabled: true,
                }),
            );
            assert.equal(setRes.ok, true);
            const bindingId = setRes.ok
                ? (setRes.result as { binding: { id: string } }).binding.id
                : "";
            assert.ok(bindingId);

            const listRes = await server.dispatchRpc(
                createRpcRequest("3", RPC.botChannelsListBindings, { channelId: "wecom" }),
            );
            assert.equal(listRes.ok, true);
            if (listRes.ok) {
                assert.equal((listRes.result as { bindings: unknown[] }).bindings.length, 1);
            }

            const delRes = await server.dispatchRpc(
                createRpcRequest("4", RPC.botChannelsDeleteBinding, { bindingId }),
            );
            assert.equal(delRes.ok, true);
            if (delRes.ok) {
                assert.equal((delRes.result as { deleted: boolean }).deleted, true);
            }
        } finally {
            await server.stop();
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });

    it("enforces inbound peer allowlist, blocks unopted group fallback, suppresses outbound echoes, and rate-limits floods", async () => {
        const home = makeTempDir("taco-bridge-sec-");
        const store = new BotChannelBindingStore(home);

        // Channel-wide binding with allowedPeerIds and default allowGroupChats (undefined/false)
        await store.set({
            channelId: "wecom",
            target: { kind: "bot", botId: "support" },
            enabled: true,
            allowedPeerIds: ["alice"],
        });

        // Disallowed peer is rejected; external group chat is rejected without allowGroupChats: true
        assert.equal(
            store.resolve("wecom", "chat-1", { peerId: "mallory", chatType: "single" }),
            undefined,
        );
        assert.equal(
            store.resolve("wecom", "grp-1", { peerId: "alice", chatType: "group" }),
            undefined,
        );
        assert.ok(store.resolve("wecom", "chat-1", { peerId: "alice", chatType: "single" }));

        // Explicit allowGroupChats: true permits group matching for allowed peers
        await store.set({
            channelId: "wecom",
            target: { kind: "bot", botId: "support" },
            enabled: true,
            allowedPeerIds: ["alice"],
            allowGroupChats: true,
        });
        assert.ok(store.resolve("wecom", "grp-1", { peerId: "alice", chatType: "group" }));

        // Outbound echo suppression + inbound rate limit
        const deliveredToGroup: string[] = [];
        const groupStore = new BotChannelBindingStore(makeTempDir("taco-bridge-rl-"));
        await groupStore.set({
            channelId: "wecom",
            chatId: "room-1",
            target: { kind: "group", groupId: "ops" },
            enabled: true,
        });
        const bridge = new BotChannelBridge({
            store: groupStore,
            getBotProfile: () =>
                makeBot({
                    toolsPolicy: {
                        fsTools: "allow",
                        shell: "allow",
                        subagents: "allow",
                        channels: { mode: "allowlist", allowedChannels: ["wecom"] },
                    },
                }),
            groupExists: (id) => id === "ops",
            ensureWorkspace: async () => {
                throw new Error("unused");
            },
            sendGroupMessage: async (p) => {
                deliveredToGroup.push(p.text);
            },
            channels: {
                sendText: async () => ({ kind: "confirmed" }),
                maxMessageLength: () => 4000,
                startedIds: () => ["wecom"],
            },
            emitBindingsUpdated: () => undefined,
            inboundRateLimitPerMinute: 2,
        });

        // Record an outbound message and verify its echo is suppressed
        await bridge.sendOutboundFromBot("support", {
            channelId: "wecom",
            peerId: "alice",
            chatId: "room-1",
            text: "Deploy complete",
        });
        const echoRes = await bridge.handleInbound({
            channelId: "wecom",
            peerId: "alice",
            chatId: "room-1",
            platformMessageId: "m-echo",
            kind: "text",
            text: "Deploy complete",
            bindingId: "b1",
        });
        assert.ok(echoRes);
        assert.equal(deliveredToGroup.length, 0);

        // Group mirror prefix echo is also suppressed
        const mirrorEchoRes = await bridge.handleInbound({
            channelId: "wecom",
            peerId: "alice",
            chatId: "room-1",
            platformMessageId: "m-mirror-echo",
            kind: "text",
            text: "【Support Bot】\nAll green!",
            bindingId: "b1",
        });
        assert.ok(mirrorEchoRes);
        assert.equal(deliveredToGroup.length, 0);

        // Rate limit allows 2 inbound messages and drops the 3rd
        for (let i = 1; i <= 3; i++) {
            await bridge.handleInbound({
                channelId: "wecom",
                peerId: "alice",
                chatId: "room-1",
                platformMessageId: `m-${i}`,
                kind: "text",
                text: `msg ${i}`,
                bindingId: "b1",
            });
        }
        assert.equal(deliveredToGroup.length, 2);
    });
});
