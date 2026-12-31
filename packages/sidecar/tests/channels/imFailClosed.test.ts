import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { RpcCall } from "@taco-ai/protocol";
import { BotChannelBindingStore } from "../../src/bots/botChannelBindingStore.ts";
import { ConversationRouter } from "../../src/channels/conversationRouter.ts";
import { DEFAULT_IM_WORKSPACE_POLICY } from "../../src/channels/imWorkspacePolicy.ts";
import {
    ImWorkspacePolicyStore,
    imWorkspacePoliciesPath,
} from "../../src/channels/imWorkspacePolicyStore.ts";
import { combineInbound } from "../../src/channels/inboxIngress.ts";
import type { ChannelInboundMessage } from "../../src/channels/types.ts";
import type { ServerRpcSurface } from "../../src/runtime/serverRpcSurface.ts";

function makeTempDir(prefix: string): string {
    return mkdtempSync(join(tmpdir(), prefix));
}

function makeMessage(overrides: Partial<ChannelInboundMessage>): ChannelInboundMessage {
    return {
        channelId: "wecom",
        peerId: "alice",
        chatId: "room-1",
        platformMessageId: "m-1",
        bindingId: "bind-1",
        kind: "text",
        text: "hello",
        ...overrides,
    };
}

function stubRouterHook(): ServerRpcSurface {
    const existing = new Set<string>();
    return {
        dispatchRpc: async (req: RpcCall) => {
            if (req.method === "session.create") {
                const sid = (req.params as { sessionId?: string }).sessionId ?? "sid-1";
                existing.add(sid);
                return { ok: true, result: { sessionId: sid } };
            }
            if (req.method === "session.history") {
                const sid = (req.params as { sessionId?: string }).sessionId ?? "";
                return existing.has(sid)
                    ? { ok: true, result: { sessionId: sid, entries: [] } }
                    : { ok: false, error: { code: "NOT_FOUND", message: "missing" } };
            }
            return { ok: true, result: {} };
        },
    } as unknown as ServerRpcSurface;
}

describe("IM fail-closed security invariants", () => {
    it("combineInbound classifies any batch containing a group message as group", () => {
        const singleFirst = combineInbound([
            makeMessage({ platformMessageId: "m-1", chatType: "single" }),
            makeMessage({ platformMessageId: "m-2", chatType: "group" }),
        ]);
        const undefinedFirst = combineInbound([
            makeMessage({ platformMessageId: "m-1" }),
            makeMessage({ platformMessageId: "m-2", chatType: "group" }),
        ]);
        const groupFirst = combineInbound([
            makeMessage({ platformMessageId: "m-1", chatType: "group" }),
            makeMessage({ platformMessageId: "m-2", chatType: "single" }),
        ]);
        const singleOnly = combineInbound([
            makeMessage({ platformMessageId: "m-1", chatType: "single" }),
            makeMessage({ platformMessageId: "m-2" }),
        ]);

        assert.equal(singleFirst.chatType, "group");
        assert.equal(undefinedFirst.chatType, "group");
        assert.equal(groupFirst.chatType, "group");
        assert.equal(singleOnly.chatType, "single");
    });

    it("ConversationRouter upgrades single to group and refuses group to single downgrade", async () => {
        const home = makeTempDir("taco-im-chattype-");
        try {
            const hook = stubRouterHook();
            const router = await ConversationRouter.load(home);

            const routed = await router.route(hook, "wecom", "alice", "room-1", undefined, {
                chatType: "single",
            });
            assert.equal(router.lookupChatType(routed.workspace), "single");

            await router.route(hook, "wecom", "alice", "room-1", undefined, {
                chatType: "group",
            });
            assert.equal(router.lookupChatType(routed.workspace), "group");

            await router.route(hook, "wecom", "alice", "room-1", undefined, {
                chatType: "single",
            });
            assert.equal(router.lookupChatType(routed.workspace), "group");

            await router.flush();
            const persisted = JSON.parse(
                readFileSync(join(home, "sessions", "im", "routing.json"), "utf8"),
            ) as Record<string, { chatType?: string }>;
            assert.equal(persisted[routed.workspace]?.chatType, "group");
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("ImWorkspacePolicyStore stays fail-closed on missing, corrupt, legacy, and backed-up corrupt files", async () => {
        const home = makeTempDir("taco-im-policy-fc-");
        const route = { channelId: "wecom", peerId: "alice", chatId: "grp-1" };
        try {
            const store = new ImWorkspacePolicyStore(home);
            assert.deepEqual(store.resolve(route), DEFAULT_IM_WORKSPACE_POLICY);

            const filePath = imWorkspacePoliciesPath("wecom", home);
            mkdirSync(join(home, "im-workspace-policies"), { recursive: true });

            // Versionless legacy policy must not be accepted as current policy.
            writeFileSync(
                filePath,
                JSON.stringify({
                    default: { tools: { shell: "allow" }, commands: { mode: "auto" } },
                }),
                "utf8",
            );
            assert.deepEqual(store.resolve(route), DEFAULT_IM_WORKSPACE_POLICY);

            // Grant then revoke so .bak.1 still contains shell: "allow".
            await store.setChannelDefault("wecom", { tools: { shell: "allow" } });
            await store.setChannelDefault("wecom", { tools: { shell: "deny" } });
            assert.equal(store.resolve(route).tools.shell, "deny");

            // Corrupting primary must NOT resurrect shell: "allow" from .bak.1.
            writeFileSync(filePath, "{corrupt", "utf8");
            assert.deepEqual(store.resolve(route), DEFAULT_IM_WORKSPACE_POLICY);

            // Group chat fsTools grant keeps shell denied and commands asking approval.
            await store.setChatOverride(route, { tools: { fsTools: "allow" } });
            const resolved = store.resolve(route);
            assert.equal(resolved.tools.fsTools, "allow");
            assert.equal(resolved.tools.shell, "deny");
            assert.equal(resolved.commands.mode, "ask");
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("BotChannelBindingStore blocks unopted group fallback and never resurrects deleted bindings from backup", async () => {
        const home = makeTempDir("taco-bot-binding-fc-");
        try {
            const store = new BotChannelBindingStore(home);
            const binding = await store.set({
                channelId: "wecom",
                target: { kind: "bot", botId: "support" },
                enabled: true,
                allowedPeerIds: ["alice"],
            });

            assert.equal(
                store.resolve("wecom", "grp-1", { peerId: "alice", chatType: "group" }),
                undefined,
            );
            assert.equal(
                store.resolve("wecom", "dm-1", { peerId: "mallory", chatType: "single" }),
                undefined,
            );
            assert.equal(
                store.resolve("wecom", "dm-1", { peerId: "alice", chatType: "single" })?.id,
                binding.id,
            );

            await store.delete(binding.id);
            assert.deepEqual(store.list("wecom"), []);

            // Corrupting primary must NOT resurrect the deleted binding from .bak.1.
            writeFileSync(join(home, "bot-channel-bindings.json"), "{corrupt", "utf8");
            assert.deepEqual(store.list("wecom"), []);
            assert.equal(
                store.resolve("wecom", "dm-1", { peerId: "alice", chatType: "single" }),
                undefined,
            );
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});
