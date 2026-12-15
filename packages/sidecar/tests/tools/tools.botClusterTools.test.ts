/**
 * Bot cluster tools: origin-gated `botUpdateSelf` (trust-tier hard boundary),
 * incremental AGENTS.md updates, same-group `botSendToGroup` refusal, and
 * surface-trimmed tool registration.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { SessionId } from "@taco-ai/protocol";
import { BotStore } from "../../src/bots/botStore.ts";
import { withBotTurnGovernance } from "../../src/bots/botTurnContext.ts";
import { withBotGroupTurnContext } from "../../src/tags/botGroupContext.ts";
import {
    type BotClusterToolBridge,
    type BotWorkStatusSnapshot,
    createBotClusterTools,
    withBotDirectRelayDepth,
} from "../../src/tools/botClusterTools.ts";
import type { TacoTool } from "../../src/tools/index.ts";

let home: string;
let botStore: BotStore;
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

function findTool(tools: TacoTool[], name: string): TacoTool {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, `expected tool ${name}`);
    return tool;
}

describe("bot cluster tools", () => {
    beforeEach(() => {
        home = makeTempDir("taco-bottools-home-");
        botStore = new BotStore({ home });
    });

    function makeBridge(overrides: Partial<BotClusterToolBridge> = {}): BotClusterToolBridge {
        return {
            selfBotId: "bot-a",
            listPeers: () => ({ bots: [], groups: [] }),
            sendDirectMessage: async () => ({
                delivered: true,
                sessionId: "peer-x" as SessionId,
            }),
            sendToGroup: async () => ({ msgId: "m1", groupId: "g1" }),
            readGroupHistory: () => ({ groupId: "g1", messages: [], hasMore: false }),
            updateSelf: async (params) => {
                // The coordinator bridge resolves append mode before the store
                // update; emulate that here by applying it against the current
                // AGENTS.md.
                const { agentsMdMode, agentsMd, ...rest } = params;
                let nextAgentsMd = agentsMd;
                if (agentsMd !== undefined && agentsMdMode === "append") {
                    const base = botStore.get("bot-a").agentsMd.trimEnd();
                    nextAgentsMd =
                        base.length > 0
                            ? `${base}\n\n${agentsMd.trim()}\n`
                            : `${agentsMd.trim()}\n`;
                }
                const updated = (
                    await botStore.update({
                        botId: "bot-a",
                        ...rest,
                        ...(nextAgentsMd !== undefined ? { agentsMd: nextAgentsMd } : {}),
                    })
                ).bot;
                return {
                    id: updated.id,
                    name: updated.name,
                    handle: updated.handle,
                    description: updated.description,
                    updatedAt: updated.updatedAt,
                };
            },
            ...overrides,
        };
    }

    it("refuses botUpdateSelf outside the owner's desktop DM", async () => {
        await botStore.create({ name: "Bot A", handle: "a" });
        const descriptionBefore = botStore.get("bot-a").bot.description;
        const tools = createBotClusterTools(makeBridge());
        const updateSelf = findTool(tools, "botUpdateSelf");

        for (const origin of ["bot-group", "bot-dm", "im-bridge", "scheduled-job"] as const) {
            await assert.rejects(
                () =>
                    withBotTurnGovernance({ origin, botId: "bot-a" }, () =>
                        updateSelf.execute(
                            "tc-1",
                            { description: "pwned" },
                            async () => undefined,
                            {
                                sessionId: "s" as SessionId,
                                sessionKind: "main",
                                isIm: false,
                                env: { cwd: "/tmp" } as never,
                                workspace: "bot://bot-a" as never,
                            },
                            {} as never,
                            {} as never,
                        ),
                    ) as Promise<unknown>,
                /only available in the owner's desktop DM/,
            );
        }
        assert.equal(botStore.get("bot-a").bot.description, descriptionBefore);
    });

    it("allows botUpdateSelf in desktop DM and supports agentsMd append", async () => {
        await botStore.create({ name: "Bot A", handle: "a" });
        const original = botStore.get("bot-a").agentsMd;
        const tools = createBotClusterTools(makeBridge());
        const updateSelf = findTool(tools, "botUpdateSelf");

        const res = (await updateSelf.execute(
            "tc-1",
            { agentsMd: "## Preferences\n- Answer in Chinese.", agentsMdMode: "append" },
            async () => undefined,
            {
                sessionId: "s" as SessionId,
                sessionKind: "main",
                isIm: false,
                env: { cwd: "/tmp" } as never,
                workspace: "bot://bot-a" as never,
            },
            {} as never,
            {} as never,
        )) as { content: Array<{ type: string; text?: string }> };
        assert.ok(!res.content[0]?.text?.includes("requires at least one field"));

        const appended = botStore.get("bot-a").agentsMd;
        assert.ok(
            appended.startsWith(original.trimEnd().slice(0, 40)),
            "append keeps the original",
        );
        assert.ok(appended.includes("## Preferences"));
        assert.ok(appended.length > original.length);
    });

    it("refuses botSendToGroup for the group that woke the bot", async () => {
        const tools = createBotClusterTools(makeBridge({ groupCount: () => 1 }));
        const sendToGroup = findTool(tools, "botSendToGroup");
        await assert.rejects(
            () =>
                withBotGroupTurnContext(
                    {
                        groupId: "g1",
                        groupName: "Dev",
                        botId: "bot-a",
                        attention: "mentioned",
                        relayDepth: 0,
                        relayLimit: 4,
                        members: [],
                    },
                    () =>
                        sendToGroup.execute(
                            "tc-1",
                            { groupId: "g1", text: "duplicate" },
                            async () => undefined,
                            {
                                sessionId: "s" as SessionId,
                                sessionKind: "main",
                                isIm: false,
                                env: { cwd: "/tmp" } as never,
                                workspace: "bot://bot-a" as never,
                            },
                            {} as never,
                            {} as never,
                        ) as Promise<unknown>,
                ),
            /cannot post to the group that woke you/,
        );
    });

    it("trims group/delegation/work tools by surface", () => {
        const bare = createBotClusterTools(
            makeBridge({ groupCount: () => 0, hasDelegatableWorkspaces: () => false }),
        );
        const bareNames = bare.map((t) => t.name);
        assert.ok(!bareNames.includes("botSendToGroup"));
        assert.ok(!bareNames.includes("groupReadHistory"));
        assert.ok(!bareNames.includes("botDelegateToWorkspace"));

        const full = createBotClusterTools(
            makeBridge({
                groupCount: () => 2,
                hasDelegatableWorkspaces: () => true,
                delegateToWorkspace: async () => ({
                    workId: "w1",
                    status: "running",
                    workspace: "/tmp/x",
                    sessionId: "s1" as SessionId,
                    background: true,
                }),
                getWorkStatus: async (workId): Promise<BotWorkStatusSnapshot | undefined> => ({
                    workId,
                    status: "running",
                }),
                cancelWork: async (workId) => ({ workId, cancelled: true, status: "accepted" }),
            }),
        );
        const fullNames = full.map((t) => t.name);
        assert.ok(fullNames.includes("botSendToGroup"));
        assert.ok(fullNames.includes("groupReadHistory"));
        assert.ok(fullNames.includes("botDelegateToWorkspace"));
        assert.ok(fullNames.includes("botWorkStatus"));
        assert.ok(fullNames.includes("botWorkCancel"));
    });

    it("propagates dmRelayDepth when botSendToGroup is called from a peer DM turn", async () => {
        let capturedDepth: number | undefined;
        const tools = createBotClusterTools(
            makeBridge({
                groupCount: () => 1,
                sendToGroup: async ({ relayDepth }) => {
                    capturedDepth = relayDepth;
                    return { msgId: "m1", groupId: "g1" };
                },
            }),
        );
        const sendToGroup = findTool(tools, "botSendToGroup");
        await withBotDirectRelayDepth(3, () =>
            sendToGroup.execute(
                "tc-dm",
                { groupId: "g1", text: "@master result" },
                async () => undefined,
                {
                    sessionId: "s" as SessionId,
                    sessionKind: "main",
                    isIm: false,
                    env: { cwd: "/tmp" } as never,
                    workspace: "bot://bot-a" as never,
                },
                {} as never,
                {} as never,
            ),
        );
        assert.equal(capturedDepth, 3);
    });
});
