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
import {
    currentBotGroupTurnContext,
    withBotGroupTurnContext,
} from "../../src/tags/botGroupContext.ts";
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

    it("mounts groupHandoff only for group sessions, validates targets, and clears on groupNoReply", async () => {
        const dmTools = createBotClusterTools(makeBridge({ groupCount: () => 1 }));
        assert.ok(!dmTools.some((t) => t.name === "groupHandoff"));
        assert.ok(!dmTools.some((t) => t.name === "groupNoReply"));

        const groupTools = createBotClusterTools(makeBridge({ groupCount: () => 1 }), {
            includeGroupTurnTools: true,
        });
        const handoff = findTool(groupTools, "groupHandoff");
        const noReply = findTool(groupTools, "groupNoReply");

        const toolCtx = {
            sessionId: "s" as SessionId,
            sessionKind: "main" as const,
            isIm: false,
            env: { cwd: "/tmp" } as never,
            workspace: "bot://bot-a" as never,
        };

        await withBotGroupTurnContext(
            {
                groupId: "g1",
                groupName: "Dev",
                botId: "bot-a",
                attention: "mentioned",
                relayDepth: 0,
                relayLimit: 4,
                members: [
                    { id: "bot-a", name: "Bot A", handle: "a" },
                    { id: "bot-b", name: "Bot B", handle: "b" },
                ],
            },
            async () => {
                // Rejects @all and self handoff.
                const rejectedRes = (await handoff.execute(
                    "tc-1",
                    { toHandles: ["@all", "a"], task: "broadcast" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                )) as { content: Array<{ type: string; text?: string }> };
                const rejectedPayload = JSON.parse(rejectedRes.content[0]?.text ?? "{}");
                assert.equal(rejectedPayload.accepted, false);
                assert.equal(currentBotGroupTurnContext()?.handoffs.length, 0);

                // Accepts valid peer handoff and records it on context.
                const okRes = (await handoff.execute(
                    "tc-2",
                    { toHandles: ["@b"], task: "check tests" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                )) as { content: Array<{ type: string; text?: string }> };
                const okPayload = JSON.parse(okRes.content[0]?.text ?? "{}");
                assert.equal(okPayload.accepted, true);
                assert.deepEqual(currentBotGroupTurnContext()?.handoffs, [
                    { botId: "bot-b", handle: "b", name: "Bot B", task: "check tests" },
                ]);

                // Calling groupNoReply clears any previously registered handoff.
                await noReply.execute(
                    "tc-3",
                    { reason: "actually resolved" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                );
                assert.equal(currentBotGroupTurnContext()?.noReply, true);
                assert.deepEqual(currentBotGroupTurnContext()?.handoffs, []);
            },
        );
    });

    it("merges sequential groupHandoff calls, rejects a 3rd target, and resets groupNoReply", async () => {
        const groupTools = createBotClusterTools(makeBridge({ groupCount: () => 1 }), {
            includeGroupTurnTools: true,
        });
        const handoff = findTool(groupTools, "groupHandoff");
        const noReply = findTool(groupTools, "groupNoReply");
        const toolCtx = {
            sessionId: "s" as SessionId,
            sessionKind: "main" as const,
            isIm: false,
            env: { cwd: "/tmp" } as never,
            workspace: "bot://bot-a" as never,
        };

        await withBotGroupTurnContext(
            {
                groupId: "g1",
                groupName: "Dev",
                botId: "bot-a",
                attention: "mentioned",
                relayDepth: 0,
                relayLimit: 6,
                members: [
                    { id: "bot-a", name: "Bot A", handle: "a" },
                    { id: "bot-b", name: "Bot B", handle: "b" },
                    { id: "bot-c", name: "Bot C", handle: "c" },
                    { id: "bot-d", name: "Bot D", handle: "d" },
                ],
            },
            async () => {
                // Start silent, then change mind and hand off: noReply must clear.
                await noReply.execute(
                    "tc-s",
                    { reason: "initial" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                );
                assert.equal(currentBotGroupTurnContext()?.noReply, true);

                await handoff.execute(
                    "tc-h1",
                    { toHandles: ["b"], task: "check api" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                );
                assert.equal(currentBotGroupTurnContext()?.noReply, false);

                // Second distinct teammate merges instead of overwriting bot-b.
                await handoff.execute(
                    "tc-h2",
                    { toHandles: ["c"], task: "check db" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                );
                assert.deepEqual(currentBotGroupTurnContext()?.handoffs, [
                    { botId: "bot-b", handle: "b", name: "Bot B", task: "check api" },
                    { botId: "bot-c", handle: "c", name: "Bot C", task: "check db" },
                ]);

                // Updating an existing teammate updates its task without consuming a new slot.
                const updateRes = (await handoff.execute(
                    "tc-h3",
                    { toHandles: ["b"], task: "check api v2" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                )) as { content: Array<{ type: string; text?: string }> };
                const updatePayload = JSON.parse(updateRes.content[0]?.text ?? "{}");
                assert.equal(updatePayload.accepted, true);
                assert.equal(currentBotGroupTurnContext()?.handoffs[0]?.task, "check api v2");

                // A 3rd distinct teammate is rejected without clobbering existing targets.
                const thirdRes = (await handoff.execute(
                    "tc-h4",
                    { toHandles: ["d"], task: "check ui" },
                    async () => undefined,
                    toolCtx,
                    {} as never,
                    {} as never,
                )) as { content: Array<{ type: string; text?: string }> };
                const thirdPayload = JSON.parse(thirdRes.content[0]?.text ?? "{}");
                assert.equal(thirdPayload.accepted, false);
                assert.equal(currentBotGroupTurnContext()?.handoffs.length, 2);
                assert.equal(currentBotGroupTurnContext()?.handoffs[0]?.botId, "bot-b");
                assert.equal(currentBotGroupTurnContext()?.handoffs[1]?.botId, "bot-c");
            },
        );
    });

    it("omits botSendToGroup inside a single-group session and allows 800-char handoff tasks", async () => {
        const singleGroupTools = createBotClusterTools(makeBridge({ groupCount: () => 1 }), {
            includeGroupTurnTools: true,
        });
        assert.ok(!singleGroupTools.some((t) => t.name === "botSendToGroup"));
        assert.ok(singleGroupTools.some((t) => t.name === "groupReadHistory"));
        assert.ok(singleGroupTools.some((t) => t.name === "groupHandoff"));
        assert.ok(singleGroupTools.some((t) => t.name === "groupNoReply"));

        const multiGroupTools = createBotClusterTools(makeBridge({ groupCount: () => 2 }), {
            includeGroupTurnTools: true,
        });
        assert.ok(multiGroupTools.some((t) => t.name === "botSendToGroup"));

        const handoff = findTool(singleGroupTools, "groupHandoff");
        const taskSchema = (
            handoff.parameters as {
                properties?: { task?: { maxLength?: number } };
            }
        ).properties?.task;
        assert.equal(taskSchema?.maxLength, 1500);

        const longTask = "Check section. ".repeat(55).trim();
        assert.ok(longTask.length > 500 && longTask.length <= 1500);
        await withBotGroupTurnContext(
            {
                groupId: "g1",
                groupName: "Dev",
                botId: "bot-a",
                attention: "mentioned",
                relayDepth: 0,
                relayLimit: 4,
                members: [
                    { id: "bot-a", name: "Bot A", handle: "a" },
                    { id: "bot-b", name: "Bot B", handle: "b" },
                ],
            },
            async () => {
                const res = (await handoff.execute(
                    "tc-long",
                    { toHandles: ["b"], task: longTask },
                    async () => undefined,
                    {
                        sessionId: "s" as SessionId,
                        sessionKind: "main" as const,
                        isIm: false,
                        env: { cwd: "/tmp" } as never,
                        workspace: "bot://bot-a" as never,
                    },
                    {} as never,
                    {} as never,
                )) as { content: Array<{ type: string; text?: string }> };
                const payload = JSON.parse(res.content[0]?.text ?? "{}");
                assert.equal(payload.accepted, true);
                assert.equal(currentBotGroupTurnContext()?.handoffs[0]?.task, longTask);
            },
        );
    });
});
