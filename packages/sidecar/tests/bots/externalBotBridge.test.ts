import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    asSessionId,
    asWorkspaceId,
    type BotGroupMessage,
    ErrorCodes,
    makeImCwd,
    RPC,
    type SessionId,
} from "@taco-ai/protocol";
import { artifactOrigin } from "../../src/artifacts/artifactOrigin.ts";
import {
    type BotDirectMessageSettlement,
    BotGroupCoordinator,
    type ExternalGroupWaveSettlement,
} from "../../src/bots/botGroupCoordinator.ts";
import { BotGroupStore } from "../../src/bots/botGroupStore.ts";
import { externalCallerBotSessionId } from "../../src/bots/botPaths.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { GroupWaveTracker } from "../../src/bots/groupWaveTracker.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import type { AgentMessage } from "../../src/runtime/pi/types.ts";
import {
    formatExternalDmSettlementNotice,
    formatExternalGroupWaveSettlementNotice,
} from "../../src/server/botNoticeFormatters.ts";
import { createBotSubsystems } from "../../src/server/botSubsystems.ts";
import { NullTransport } from "../../src/server/nullTransport.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { buildAvailableBotsContextHook, tagRegistry } from "../../src/tags/index.ts";
import { inboundMessageMeta } from "../../src/tags/messageMeta.ts";
import { createBotClusterTools } from "../../src/tools/botClusterTools.ts";
import { WorkspaceAssociationStore } from "../../src/workspace/associationStore.ts";

function messageText(msg: AgentMessage | undefined): string {
    if (!msg || !("content" in msg)) return "";
    const content = msg.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
}

function withTempHome(fn: (home: string) => Promise<void> | void): Promise<void> {
    const tmp = mkdtempSync(join(tmpdir(), "taco-ext-bot-"));
    const prevHome = process.env.TACO_HOME;
    process.env.TACO_HOME = tmp;
    return Promise.resolve()
        .then(() => fn(tmp))
        .finally(() => {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            rmSync(tmp, { recursive: true, force: true });
        });
}

describe("external bot & group perception and dispatch", () => {
    it("registers available_bots and bot_dispatch_result tags with expected policies", () => {
        const available = tagRegistry.available_bots;
        assert.ok(available);
        assert.equal(available.scope, "user-context");
        assert.equal(available.compression.kind, "drop");
        assert.equal(available.tuiVisibility, "hidden");

        const result = tagRegistry.bot_dispatch_result;
        assert.ok(result);
        assert.equal(result.scope, "user-context");
        assert.equal(result.compression.kind, "summarize");
        assert.equal(result.tuiVisibility, "hidden");
    });

    it("injects <available_bots> dynamically and omits groupReadHistory hint when disallowed", () => {
        let snapshot: Parameters<typeof buildAvailableBotsContextHook>[0] extends () => infer R
            ? R
            : never = {
            bots: [],
            groups: [],
        };
        const hook = buildAvailableBotsContextHook(() => snapshot);

        assert.equal(hook({ messages: [] }), undefined);

        snapshot = {
            bots: [
                {
                    id: "reviewer",
                    name: "Code Reviewer",
                    handle: "reviewer",
                    description: "Reviews pull requests carefully",
                },
            ],
            groups: [
                {
                    id: "dev-team",
                    name: "Dev Team",
                    description: "Engineering discussions",
                    memberHandles: ["reviewer"],
                },
            ],
            allowGroupHistory: true,
        };
        const injected = hook({ messages: [] });
        assert.ok(injected);
        const text = messageText(injected.messages.at(-1));
        assert.match(text, /<available_bots>/);
        assert.match(text, /Code Reviewer \(@reviewer, id: reviewer\)/);
        assert.match(text, /Dev Team \(id: dev-team, members: @reviewer\)/);
        assert.match(text, /botSendMessage/);
        assert.match(text, /botSendToGroup/);
        assert.match(text, /groupReadHistory/);

        snapshot = {
            ...snapshot,
            allowGroupHistory: false,
            allowWorkTools: false,
            allowPeerDetails: false,
        };
        const groupChatText = messageText(hook({ messages: [] })?.messages.at(-1));
        assert.ok(!groupChatText.includes("groupReadHistory"));
        assert.ok(!groupChatText.includes("botWorkStatus"));
        assert.ok(!groupChatText.includes("botWorkCancel"));
        assert.ok(!groupChatText.includes("capabilities"));
        assert.ok(!groupChatText.includes("associated workspaces"));

        // Removing all bots/groups immediately omits the tag on the next call.
        snapshot = { bots: [], groups: [] };
        assert.equal(hook({ messages: [] }), undefined);
    });

    it("mounts 6 external tools on local/IM-DM and clamps IM group chats (A2)", async () => {
        await withTempHome(async () => {
            const projectDir = mkdtempSync(join(tmpdir(), "taco-ext-proj-"));
            const server = new SidecarServer({
                transport: new NullTransport(),
                providerKeyStore: new ProviderKeyStore({}),
            });
            try {
                const bot = (
                    await server.bots.create({
                        name: "Helper",
                        handle: "helper",
                        description: "General helper",
                    })
                ).bot;
                await server.associations.set(
                    { scope: "workspace", id: `bot://${bot.id}` },
                    { entries: [{ path: projectDir }] },
                );
                await server.bots.create({
                    name: "Archived One",
                    handle: "archived-one",
                });
                const archived = (await server.bots.list({})).bots.find(
                    (b) => b.handle === "archived-one",
                );
                assert.ok(archived);
                await server.bots.update({ botId: archived.id, archived: true });
                const group = (
                    await server.botGroups.create({
                        name: "Ops",
                        memberBotIds: [bot.id],
                    })
                ).group;

                const localWs = await server.ensureWorkspace(asWorkspaceId(projectDir));
                // 1v1 IM direct chat: peerId === chatId -> trusted ("single").
                const imDmWs = await server.ensureWorkspace(
                    asWorkspaceId(makeImCwd("wechat", "u1", "u1")),
                );
                // IM external group chat: peerId !== chatId -> untrusted ("group").
                const imGroupWs = await server.ensureWorkspace(
                    asWorkspaceId(makeImCwd("wechat", "u1", "room-1")),
                );

                for (const ws of [localWs, imDmWs]) {
                    const names = new Set(ws.tools.map((t) => t.name));
                    for (const expected of [
                        "botListPeers",
                        "botSendMessage",
                        "botSendToGroup",
                        "groupReadHistory",
                        "botWorkStatus",
                        "botWorkCancel",
                    ]) {
                        assert.equal(
                            names.has(expected),
                            true,
                            `expected ${expected} on ${ws.workspaceKey}`,
                        );
                    }
                    for (const forbidden of [
                        "botUpdateSelf",
                        "groupNoReply",
                        "botDelegateToWorkspace",
                        "botListChannelTargets",
                        "botSendToChannel",
                    ]) {
                        assert.equal(
                            names.has(forbidden),
                            false,
                            `unexpected ${forbidden} on ${ws.workspaceKey}`,
                        );
                    }
                }

                // External tool descriptions must speak from caller perspective, not bot perspective.
                const listDesc = localWs.tools.find((t) => t.name === "botListPeers")?.description;
                const sendGroupDesc = localWs.tools.find(
                    (t) => t.name === "botSendToGroup",
                )?.description;
                const historyDesc = localWs.tools.find(
                    (t) => t.name === "groupReadHistory",
                )?.description;
                assert.ok(listDesc && !/peer bots|you belong to/i.test(listDesc));
                assert.ok(listDesc && /capabilities/i.test(listDesc));
                const imGroupListDesc = imGroupWs.tools.find(
                    (t) => t.name === "botListPeers",
                )?.description;
                assert.ok(imGroupListDesc && !/capabilities/i.test(imGroupListDesc));
                assert.ok(sendGroupDesc && !/you belong to/i.test(sendGroupDesc));
                assert.ok(historyDesc && !/you belong to/i.test(historyDesc));

                // IM group chat omits groupReadHistory, botWorkStatus, botWorkCancel, workspaces, and capabilities.
                const imGroupNames = new Set(imGroupWs.tools.map((t) => t.name));
                assert.equal(imGroupNames.has("botListPeers"), true);
                assert.equal(imGroupNames.has("botSendMessage"), true);
                assert.equal(imGroupNames.has("botSendToGroup"), true);
                assert.equal(imGroupNames.has("groupReadHistory"), false);
                assert.equal(imGroupNames.has("botWorkStatus"), false);
                assert.equal(imGroupNames.has("botWorkCancel"), false);

                // Default IM policy still denies fs and shell tools.
                assert.equal(
                    imDmWs.tools.some((t) => t.name === "shell"),
                    false,
                );
                assert.equal(
                    imDmWs.tools.some((t) => t.name === "read"),
                    false,
                );
                assert.equal(
                    imDmWs.tools.some((t) => t.name === "write"),
                    false,
                );

                const dmListTool = imDmWs.tools.find((t) => t.name === "botListPeers");
                assert.ok(dmListTool);
                const dmListRes = (await dmListTool.execute(
                    "tc1",
                    {},
                    (() => undefined) as never,
                    { workspace: imDmWs.workspaceKey, sessionId: asSessionId("s1") } as never,
                    {} as never,
                    { abortSignal: new AbortController().signal } as never,
                )) as {
                    details: {
                        bots: Array<{
                            id: string;
                            workspaces?: string[];
                            capabilities?: { fsTools: string; shell: string; subagents: string };
                        }>;
                        groups: Array<{ id: string }>;
                    };
                };
                const helperInDm = dmListRes.details.bots.find((b) => b.id === bot.id);
                assert.ok(helperInDm);
                assert.ok(helperInDm.workspaces?.includes(projectDir.split("/").pop() ?? ""));
                assert.ok(helperInDm.capabilities);
                assert.ok(!dmListRes.details.bots.some((b) => b.id === archived.id));
                assert.ok(dmListRes.details.groups.some((g) => g.id === group.id));

                const groupListTool = imGroupWs.tools.find((t) => t.name === "botListPeers");
                assert.ok(groupListTool);
                const groupListRes = (await groupListTool.execute(
                    "tc2",
                    {},
                    (() => undefined) as never,
                    { workspace: imGroupWs.workspaceKey, sessionId: asSessionId("s2") } as never,
                    {} as never,
                    { abortSignal: new AbortController().signal } as never,
                )) as {
                    details: {
                        bots: Array<{
                            id: string;
                            workspaces?: string[];
                            capabilities?: { fsTools: string; shell: string; subagents: string };
                        }>;
                    };
                };
                const helperInGroup = groupListRes.details.bots.find((b) => b.id === bot.id);
                assert.ok(helperInGroup);
                assert.equal(helperInGroup.workspaces, undefined);
                assert.equal(helperInGroup.capabilities, undefined);
            } finally {
                await server.stop();
                rmSync(projectDir, { recursive: true, force: true });
            }
        });
    });

    it("propagates trust by IM chat type: 1v1 DM trusted, IM group untrusted", async () => {
        await withTempHome(async (home) => {
            const botStore = new BotStore({ home });
            const groupStore = new BotGroupStore({ home });
            const bot = (await botStore.create({ name: "Coder", handle: "coder" })).bot;

            const seenDmCalls: Array<{
                sessionId: SessionId;
                externallyInfluenced?: boolean;
                workTracked?: boolean;
                senderLabel: string;
            }> = [];
            const seenGroupCalls: Array<{
                externallyInfluenced?: boolean;
                uiLocale?: string;
            }> = [];
            const settlements: BotDirectMessageSettlement[] = [];
            const startedWorks: Array<{
                sourceBotId?: string;
                sourceSessionId?: string;
                title: string;
            }> = [];
            const publishedGroupMsgs: BotGroupMessage[] = [];

            const coord = new BotGroupCoordinator({
                botStore,
                groupStore,
                executor: {
                    runGroupTurn: async ({ groupContext, uiLocale }) => {
                        seenGroupCalls.push({
                            externallyInfluenced: groupContext.externallyInfluenced,
                            uiLocale,
                        });
                        return { text: "ok", noReply: false };
                    },
                    runDirectMessageTurn: async (params) => {
                        seenDmCalls.push({
                            sessionId: params.sessionId,
                            externallyInfluenced: params.externallyInfluenced,
                            workTracked: params.workTracked,
                            senderLabel: params.senderLabel,
                        });
                        return { text: `Done: ${params.promptText.split("\n").at(-1)}` };
                    },
                },
                getWork: () => ({
                    startDelegation: async (args) => {
                        startedWorks.push({
                            sourceBotId: args.sourceBotId,
                            sourceSessionId: args.sourceSessionId,
                            title: args.title,
                        });
                        return {
                            schemaVersion: 1,
                            workId: `w-${startedWorks.length}`,
                            revision: 0,
                            kind: "delegation",
                            title: args.title,
                            sourceEventId: args.sourceEventId,
                            workspace: args.workspace,
                            parentSessionId: args.sessionId,
                            status: "running",
                            ownerInstanceId: "test",
                            createdAt: Date.now(),
                            updatedAt: Date.now(),
                            attempt: { attemptId: "a1", startedAt: Date.now() },
                        };
                    },
                    executeDelegation: async (work, run) => {
                        await run();
                        return { ...work, status: "completed" };
                    },
                }),
                emitGroupUpdated: () => undefined,
                emitGroupMessage: ({ message }) => publishedGroupMsgs.push(message),
                emitMemberStatus: () => undefined,
                onDirectMessageSettled: (s) => {
                    settlements.push(s);
                },
            });

            // 1v1 IM direct chat (untrusted: false/omitted) stays trusted.
            const imDmWorkspace = asWorkspaceId(makeImCwd("wechat", "u1", "u1"));
            const syncRes = await coord.sendExternalDirectMessage(
                { kind: "im", workspace: imDmWorkspace, label: "IM · wechat · u1" },
                bot.id,
                "Check build",
                { waitForReply: true, sourceSessionId: asSessionId("im-s1") },
            );
            assert.equal(syncRes.delivered, true);
            assert.equal(syncRes.async, false);
            assert.equal(syncRes.replyText, "Done: Check build");
            assert.equal(syncRes.sessionId, externalCallerBotSessionId(bot.id, imDmWorkspace));
            assert.equal(seenDmCalls[0]?.externallyInfluenced, undefined);
            assert.equal(seenDmCalls[0]?.workTracked, true);
            assert.equal(seenDmCalls[0]?.senderLabel, "IM · wechat · u1");
            assert.equal(startedWorks[0]?.sourceBotId, undefined);

            // Untrusted IM group chat clamps DM to externallyInfluenced: true.
            const imGroupWorkspace = asWorkspaceId(makeImCwd("wechat", "u2", "room-1"));
            await coord.sendExternalDirectMessage(
                {
                    kind: "im",
                    workspace: imGroupWorkspace,
                    label: "IM · wechat · u2",
                    untrusted: true,
                },
                bot.id,
                "Read logs",
                { sourceSessionId: asSessionId("im-gs1") },
            );
            await coord.drain();
            assert.equal(seenDmCalls[1]?.externallyInfluenced, true);
            assert.equal(settlements[0]?.externallyInfluenced, true);

            // Untrusted IM group chat sets sender.origin = "im-bridge" and clamps group turns.
            const group = (await coord.control.create({ name: "G", memberBotIds: [bot.id] })).group;
            await coord.sendExternalToGroup({
                groupId: group.id,
                text: "@coder inspect",
                caller: {
                    kind: "im",
                    workspace: imGroupWorkspace,
                    label: "IM · wechat · u2",
                    untrusted: true,
                },
                sourceSessionId: asSessionId("im-gs1"),
                uiLocale: "en",
            });
            await coord.drain();
            assert.equal(publishedGroupMsgs[0]?.sender.origin, "im-bridge");
            assert.equal(seenGroupCalls[0]?.externallyInfluenced, true);
            assert.equal(seenGroupCalls[0]?.uiLocale, "en");
        });
    });

    it("tracks external group waves across relays, single-member abort, and English relay limit", async () => {
        await withTempHome(async (home) => {
            const botStore = new BotStore({ home });
            const groupStore = new BotGroupStore({ home });
            const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
            const rev = (await botStore.create({ name: "Rev", handle: "rev" })).bot;
            const published: BotGroupMessage[] = [];
            const waves: ExternalGroupWaveSettlement[] = [];
            let abortResolve: (() => void) | undefined;

            const coord = new BotGroupCoordinator({
                botStore,
                groupStore,
                executor: {
                    runGroupTurn: async ({ botId, groupContext, signal }) => {
                        if (groupContext.groupName === "Relay Group") {
                            if (botId === eng.id) {
                                return {
                                    text: "Drafted fix. Please review.",
                                    noReply: false,
                                    handoffs: [
                                        {
                                            botId: rev.id,
                                            handle: rev.handle,
                                            name: rev.name,
                                            task: "Review the drafted fix",
                                        },
                                    ],
                                };
                            }
                            return { text: "LGTM from reviewer.", noReply: false };
                        }
                        if (groupContext.groupName === "Limit Group") {
                            return botId === eng.id
                                ? {
                                      text: "ping",
                                      noReply: false,
                                      handoffs: [
                                          {
                                              botId: rev.id,
                                              handle: rev.handle,
                                              name: rev.name,
                                              task: "ping",
                                          },
                                      ],
                                  }
                                : {
                                      text: "pong",
                                      noReply: false,
                                      handoffs: [
                                          {
                                              botId: eng.id,
                                              handle: eng.handle,
                                              name: eng.name,
                                              task: "pong",
                                          },
                                      ],
                                  };
                        }
                        if (groupContext.groupName === "Silent Group") {
                            return { text: "", noReply: true };
                        }
                        await new Promise<void>((resolve) => {
                            abortResolve = resolve;
                            signal.addEventListener("abort", () => resolve(), { once: true });
                        });
                        return { text: "never", noReply: true };
                    },
                    runDirectMessageTurn: async () => undefined,
                },
                emitGroupUpdated: () => undefined,
                emitGroupMessage: ({ message }) => published.push(message),
                emitMemberStatus: () => undefined,
                onExternalGroupWaveSettled: (w) => {
                    waves.push(w);
                },
            });

            const caller = {
                kind: "im" as const,
                workspace: asWorkspaceId(makeImCwd("wechat", "u1", "u1")),
                label: "IM · wechat · u1",
            };

            // 1. Multi-turn relay settles into ONE consolidated wave.
            const relayGroup = (
                await coord.control.create({ name: "Relay Group", memberBotIds: [eng.id, rev.id] })
            ).group;
            await coord.sendExternalToGroup({
                groupId: relayGroup.id,
                text: "@eng investigate login bug",
                caller,
                sourceSessionId: asSessionId("im-relay"),
            });
            await coord.drain();
            assert.equal(waves.length, 1);
            assert.equal(waves[0]?.aborted, false);
            assert.equal(waves[0]?.replies.length, 2);

            // Non-member trusted caller can inspect history.
            assert.equal(
                coord.readGroupHistoryPublic({ groupId: relayGroup.id }).messages.length,
                3,
            );

            // 2. Zero-reply ambient wave still settles cleanly.
            const silentGroup = (
                await coord.control.create({ name: "Silent Group", memberBotIds: [eng.id] })
            ).group;
            await coord.sendExternalToGroup({
                groupId: silentGroup.id,
                text: "anyone there?",
                caller,
                sourceSessionId: asSessionId("im-silent"),
            });
            await coord.drain();
            const silentWave = waves[1];
            assert.ok(silentWave);
            assert.equal(silentWave.replies.length, 0);
            assert.equal(silentWave.aborted, false);
            assert.match(
                formatExternalGroupWaveSettlementNotice(silentWave),
                /chose to stay silent/,
            );

            // 3. Single-member abort marks active wave aborted (not silent).
            const singleAbortGroup = (
                await coord.control.create({ name: "Abort Group", memberBotIds: [eng.id] })
            ).group;
            await coord.sendExternalToGroup({
                groupId: singleAbortGroup.id,
                text: "@eng long task",
                caller,
                sourceSessionId: asSessionId("im-abort-1"),
            });
            await new Promise((r) => setTimeout(r, 20));
            coord.control.abort(singleAbortGroup.id, eng.id);
            abortResolve?.();
            await coord.drain();
            const abortedWave = waves[2];
            assert.ok(abortedWave);
            assert.equal(abortedWave.aborted, true);
            assert.match(
                formatExternalGroupWaveSettlementNotice(abortedWave),
                /aborted before any member replied/,
            );

            // 4. uiLocale: "en" yields English relay truncation notice.
            const limitGroup = (
                await coord.control.create({
                    name: "Limit Group",
                    memberBotIds: [eng.id, rev.id],
                    relayLimit: 2,
                })
            ).group;
            await coord.sendExternalToGroup({
                groupId: limitGroup.id,
                text: "@eng start",
                caller,
                sourceSessionId: asSessionId("im-limit"),
                uiLocale: "en",
            });
            await coord.drain();
            const sysMsg = published.find(
                (m) => m.groupId === limitGroup.id && m.sender.kind === "system",
            );
            assert.ok(sysMsg);
            assert.match(sysMsg.content, /Automatic relay limit reached/);
        });
    });

    it("isolates single-member abort per wave and keeps partial waves completed", () => {
        const tracker = new GroupWaveTracker();
        const ws = asWorkspaceId(makeImCwd("wechat", "u1", "u1"));

        // Wave A targets @eng only.
        tracker.start({
            causalTag: "wave-eng-only",
            groupId: "g1",
            groupName: "G1",
            sourceWorkspace: ws,
            sourceSessionId: asSessionId("s-a"),
            triggerMsgId: "m-a",
        });
        tracker.recordTargetMember("wave-eng-only", "eng");
        tracker.beginTask("wave-eng-only");

        // Wave B targets @rev only in the same group.
        tracker.start({
            causalTag: "wave-rev-only",
            groupId: "g1",
            groupName: "G1",
            sourceWorkspace: ws,
            sourceSessionId: asSessionId("s-b"),
            triggerMsgId: "m-b",
        });
        tracker.recordTargetMember("wave-rev-only", "rev");
        tracker.beginTask("wave-rev-only");

        // Wave C targets both @eng and @rev in the same group.
        tracker.start({
            causalTag: "wave-both",
            groupId: "g1",
            groupName: "G1",
            sourceWorkspace: ws,
            sourceSessionId: asSessionId("s-c"),
            triggerMsgId: "m-c",
        });
        tracker.recordTargetMember("wave-both", "eng");
        tracker.recordTargetMember("wave-both", "rev");
        tracker.beginTask("wave-both");
        tracker.beginTask("wave-both");

        // Abort only @eng.
        tracker.markMemberAborted("g1", "eng");

        // Wave A (@eng only, 0 replies) settles as aborted.
        const settledA = tracker.endTask("wave-eng-only");
        assert.ok(settledA);
        assert.equal(settledA.aborted, true);
        assert.deepEqual(settledA.abortedBotIds, ["eng"]);

        // Wave B (@rev only) is untouched and settles as completed.
        tracker.recordReply("wave-rev-only", {
            msgId: "r-b",
            groupId: "g1",
            sender: { kind: "bot", id: "rev", name: "Rev", handle: "rev" },
            content: "rev ok",
            mentions: { all: false, botIds: [] },
            relayDepth: 1,
            createdAt: Date.now(),
        });
        const settledB = tracker.endTask("wave-rev-only");
        assert.ok(settledB);
        assert.equal(settledB.aborted, false);
        assert.equal(settledB.abortedBotIds, undefined);

        // Wave C (@eng + @rev, rev replied) settles as completed with partial-abort note.
        assert.equal(tracker.endTask("wave-both"), undefined);
        tracker.recordReply("wave-both", {
            msgId: "r-c",
            groupId: "g1",
            sender: { kind: "bot", id: "rev", name: "Rev", handle: "rev" },
            content: "partial ok",
            mentions: { all: false, botIds: [] },
            relayDepth: 1,
            createdAt: Date.now(),
        });
        const settledC = tracker.endTask("wave-both");
        assert.ok(settledC);
        assert.equal(settledC.aborted, false);
        assert.deepEqual(settledC.abortedBotIds, ["eng"]);
        const noticeC = formatExternalGroupWaveSettlementNotice(settledC);
        assert.match(noticeC, /status="completed"/);
        assert.match(noticeC, /some member turns were cancelled/);
    });

    it("never silently drops in-flight waves during TTL cleanup or capacity eviction", () => {
        let now = 1_000;
        const tracker = new GroupWaveTracker({ ttlMs: 100, maxEntries: 2, now: () => now });
        const ws = asWorkspaceId(makeImCwd("wechat", "u1", "u1"));
        const sid = asSessionId("s1");

        // Wave 1 is in-flight (pendingTasks = 1) and older than TTL.
        assert.deepEqual(
            tracker.start({
                causalTag: "c1",
                groupId: "g1",
                groupName: "G1",
                sourceWorkspace: ws,
                sourceSessionId: sid,
                triggerMsgId: "m1",
            }),
            [],
        );
        tracker.beginTask("c1");

        // Wave 2 is idle (pendingTasks = 0).
        tracker.start({
            causalTag: "c2",
            groupId: "g2",
            groupName: "G2",
            sourceWorkspace: ws,
            sourceSessionId: sid,
            triggerMsgId: "m2",
        });

        // Advance past TTL: c2 (idle) is dropped, c1 (in-flight) is preserved.
        now = 2_000;
        const evictedOnIdleDrop = tracker.start({
            causalTag: "c3",
            groupId: "g3",
            groupName: "G3",
            sourceWorkspace: ws,
            sourceSessionId: sid,
            triggerMsgId: "m3",
        });
        assert.deepEqual(evictedOnIdleDrop, []);
        tracker.beginTask("c3");

        // Both c1 and c3 are in-flight and at capacity (2). Starting c4 force-evicts c1 with aborted: true.
        const evictedInFlight = tracker.start({
            causalTag: "c4",
            groupId: "g4",
            groupName: "G4",
            sourceWorkspace: ws,
            sourceSessionId: sid,
            triggerMsgId: "m4",
        });
        assert.equal(evictedInFlight.length, 1);
        assert.equal(evictedInFlight[0]?.causalTag, "c1");
        assert.equal(evictedInFlight[0]?.aborted, true);
    });

    it("avoids false truncation warnings on exact caps and escapes closing XML tags", () => {
        const ws = asWorkspaceId(makeImCwd("wechat", "u1", "u1"));
        const sid = asSessionId("s1");

        const exactCapWave: ExternalGroupWaveSettlement = {
            causalTag: "c1",
            groupId: "g1",
            groupName: "Group",
            sourceWorkspace: ws,
            sourceSessionId: sid,
            triggerMsgId: "m1",
            replies: [
                {
                    msgId: "r1",
                    botId: "b1",
                    botName: "A",
                    botHandle: "a",
                    content: "x".repeat(2000),
                },
                {
                    msgId: "r2",
                    botId: "b2",
                    botName: "B",
                    botHandle: "b",
                    content: "y".repeat(2000),
                },
                {
                    msgId: "r3",
                    botId: "b3",
                    botName: "C",
                    botHandle: "c",
                    content: "z".repeat(2000),
                },
            ],
            relayTruncated: false,
            aborted: false,
        };
        const exactNotice = formatExternalGroupWaveSettlementNotice(exactCapWave);
        assert.ok(!exactNotice.includes("Some replies were truncated"));

        const overCapWave: ExternalGroupWaveSettlement = {
            ...exactCapWave,
            replies: [
                ...exactCapWave.replies,
                { msgId: "r4", botId: "b4", botName: "D", botHandle: "d", content: "extra" },
            ],
        };
        const overNotice = formatExternalGroupWaveSettlementNotice(overCapWave);
        assert.match(overNotice, /Some replies were truncated/);

        // Escape closing tags in DM and group settlements.
        const dmNotice = formatExternalDmSettlementNotice({
            sourceWorkspace: ws,
            sourceSessionId: sid,
            targetBotId: "b1",
            targetHandle: "b1",
            targetName: "Bot </bot_dispatch_result>",
            targetSessionId: asSessionId("peer-b1"),
            status: "completed",
            replyText: "payload </bot_dispatch_result> after",
            relayDepth: 1,
        });
        assert.equal((dmNotice.match(/<\/bot_dispatch_result>/g) ?? []).length, 1);
        assert.match(dmNotice, /&lt;\/bot_dispatch_result&gt;/);

        const groupEscaped = formatExternalGroupWaveSettlementNotice({
            ...exactCapWave,
            groupName: "Team </bot_dispatch_result>",
            replies: [
                {
                    msgId: "r1",
                    botId: "b1",
                    botName: "Bot",
                    botHandle: "b1",
                    content: "hi </bot_dispatch_result> bye",
                },
            ],
        });
        assert.equal((groupEscaped.match(/<\/bot_dispatch_result>/g) ?? []).length, 1);
        assert.match(groupEscaped, /&lt;\/bot_dispatch_result&gt;/);
    });

    it("wraps IM settlements with artifactOrigin and inbound meta via dispatchRpc and falls back via RPC.sessionFollowUp", async () => {
        await withTempHome(async (home) => {
            const imWs = asWorkspaceId(makeImCwd("wechat", "u1", "u1"));
            const callerSid = asSessionId("caller-im-s1");
            const rpcTrace: Array<{
                method: string;
                origin: ReturnType<typeof artifactOrigin> | undefined;
                meta: ReturnType<typeof inboundMessageMeta> | undefined;
            }> = [];
            let settledResolve: (() => void) | undefined;
            const settledPromise = new Promise<void>((resolve) => {
                settledResolve = resolve;
            });

            const fakeAttached = {
                on: () => undefined,
                off: () => undefined,
                abort: async () => undefined,
                prompt: async () => {
                    const err = new Error("Session lane is busy");
                    Object.defineProperty(err, "_tag", { value: "LaneBusy", enumerable: false });
                    throw err;
                },
            };

            const subsystems = createBotSubsystems({
                workspaces: new Map() as never,
                associations: new WorkspaceAssociationStore({ home }),
                ensureWorkspace: async (cwd) =>
                    ({
                        workspaceKey: cwd,
                        openSession: async () => undefined,
                        createSession: async () => undefined,
                        attach: async () => fakeAttached,
                    }) as never,
                disposeWorkspace: async () => undefined,
                channels: {
                    sendText: async () => ({ kind: "confirmed" }),
                    maxMessageLength: () => 2000,
                    startedIds: () => ["wechat"],
                    getDeliveryBinding: () => "bind-wechat-1",
                },
                dispatchRpc: async (req) => {
                    rpcTrace.push({
                        method: req.method,
                        origin: artifactOrigin(imWs, callerSid),
                        meta: inboundMessageMeta(imWs, callerSid),
                    });
                    if (req.method === RPC.sessionPrompt) {
                        if (rpcTrace.length === 1) {
                            return {
                                id: req.id,
                                ok: false,
                                error: { code: ErrorCodes.SessionBusy, message: "busy" },
                            };
                        }
                        settledResolve?.();
                        return { id: req.id, ok: true, result: { assistantMessage: null } };
                    }
                    assert.equal(req.method, RPC.sessionFollowUp);
                    // Simulate lane becoming idle before enqueue -> triggers one prompt retry.
                    return { id: req.id, ok: true, result: { mode: "idle" } };
                },
                getFallbackDefaults: () => ({}),
                getBroadcasts: () => ({
                    botsUpdated: () => undefined,
                    botStatus: () => undefined,
                    botChannelBindingsUpdated: () => undefined,
                    botGroupUpdated: () => undefined,
                    botGroupMessage: () => undefined,
                    botGroupMemberStatus: () => undefined,
                }),
            });

            try {
                const target = (await subsystems.bots.create({ name: "Ops", handle: "ops" })).bot;
                const group = (
                    await subsystems.botGroups.create({
                        name: "Incident",
                        memberBotIds: [target.id],
                    })
                ).group;
                const extBridge = subsystems.createExternalToolBridge({
                    kind: "im",
                    key: imWs,
                    sessionCwd: imWs,
                    executionCwd: imWs,
                    projectRoot: imWs,
                    route: { channelId: "wechat", peerId: "u1", chatId: "u1" },
                });
                const tools = createBotClusterTools(extBridge);
                assert.equal(
                    tools.some((t) => t.name === "botUpdateSelf"),
                    false,
                );
                assert.equal(
                    tools.some((t) => t.name === "groupReadHistory"),
                    true,
                );
                assert.equal(
                    tools.some((t) => t.name === "botWorkStatus"),
                    true,
                );

                // IM group chat bridge rejects readGroupHistory and work ledger tools directly too.
                const imGroupWs = asWorkspaceId(makeImCwd("wechat", "u1", "room-1"));
                const imGroupBridge = subsystems.createExternalToolBridge({
                    kind: "im",
                    key: imGroupWs,
                    sessionCwd: imGroupWs,
                    executionCwd: imGroupWs,
                    projectRoot: imGroupWs,
                    route: { channelId: "wechat", peerId: "u1", chatId: "room-1" },
                });
                assert.throws(
                    () => imGroupBridge.readGroupHistory({ groupId: group.id }),
                    /not available/,
                );
                await assert.rejects(
                    () => imGroupBridge.getWorkStatus?.("w-1") ?? Promise.resolve(undefined),
                    /not available/,
                );
                await assert.rejects(
                    () => imGroupBridge.cancelWork?.("w-1") ?? Promise.resolve(undefined),
                    /not available/,
                );

                await extBridge.sendToGroup({
                    groupId: group.id,
                    text: "@ops status?",
                    relayDepth: 0,
                    sourceSessionId: callerSid,
                });
                await Promise.race([
                    settledPromise,
                    new Promise((_resolve, reject) =>
                        setTimeout(
                            () => reject(new Error("timed out waiting for RPC retry")),
                            2000,
                        ),
                    ),
                ]);
                assert.deepEqual(
                    rpcTrace.map((t) => t.method),
                    [RPC.sessionPrompt, RPC.sessionFollowUp, RPC.sessionPrompt],
                );
                const expectedOrigin = {
                    workspace: imWs,
                    sessionId: callerSid,
                    target: {
                        channelId: "wechat",
                        peerId: "u1",
                        chatId: "u1",
                        bindingId: "bind-wechat-1",
                    },
                };
                assert.deepEqual(rpcTrace[0]?.origin, expectedOrigin);
                assert.equal(rpcTrace[0]?.meta?.sender, "Bot group · Incident");
                assert.equal(rpcTrace[1]?.meta?.sender, "Bot group · Incident");
                assert.deepEqual(rpcTrace[2]?.origin, expectedOrigin);
                assert.equal(rpcTrace[2]?.meta?.sender, "Bot group · Incident");
            } finally {
                subsystems.stop();
            }
        });
    });

    it("omits external bot tools on workspaces constructed without botSubsystems", async () => {
        await withTempHome(async (home) => {
            const wsDir = join(home, "plain");
            mkdirSync(wsDir, { recursive: true });
            const { WorkspaceRuntime } = await import("../../src/runtime/workspace.ts");
            const { createWorkspaceScope } = await import("../../src/workspace/workspaceScope.ts");
            const ws = new WorkspaceRuntime({
                providerKeyStore: new ProviderKeyStore({}),
                scope: createWorkspaceScope(asWorkspaceId(wsDir)),
                sessionsRoot: join(home, "sessions"),
            });
            try {
                const names = new Set(ws.tools.map((t) => t.name));
                assert.equal(names.has("botListPeers"), false);
                assert.equal(names.has("botSendMessage"), false);
                assert.equal(names.has("botSendToGroup"), false);
            } finally {
                await ws.dispose();
            }
        });
    });
});
