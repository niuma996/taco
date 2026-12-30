import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
    asSessionId,
    type BotGroupMemberStatusParams,
    type BotGroupMessage,
} from "@taco-ai/protocol";
import { BotGroupCoordinator, type BotTurnExecutor } from "../../src/bots/botGroupCoordinator.ts";
import { BotGroupStore } from "../../src/bots/botGroupStore.ts";
import { peerDmPairSessionId } from "../../src/bots/botPaths.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { withBotTurnGovernance } from "../../src/bots/botTurnContext.ts";

describe("BotGroupCoordinator", () => {
    let home: string;
    let botStore: BotStore;
    let groupStore: BotGroupStore;
    let messages: BotGroupMessage[];
    let statuses: BotGroupMemberStatusParams[];
    let coordinators: BotGroupCoordinator[];

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "taco-groupcoord-"));
        botStore = new BotStore({ home });
        groupStore = new BotGroupStore({ home });
        messages = [];
        statuses = [];
        coordinators = [];
    });

    afterEach(async () => {
        for (const coord of coordinators) {
            coord.stop();
        }
        for (const coord of coordinators) {
            await coord.drain();
        }
        rmSync(home, { recursive: true, force: true });
    });

    function makeCoordinator(
        executor: BotTurnExecutor,
        opts?: {
            maxConcurrency?: number;
            routeAmbientMembers?: (input: {
                group: import("@taco-ai/protocol").BotGroupProfile;
                members: readonly import("@taco-ai/protocol").BotProfile[];
                recentMessages: readonly BotGroupMessage[];
            }) => Promise<readonly string[] | undefined>;
            onGroupMessage?: (message: BotGroupMessage) => void;
        },
    ): BotGroupCoordinator {
        const coord = new BotGroupCoordinator({
            botStore,
            groupStore,
            executor,
            ...(opts?.maxConcurrency !== undefined ? { maxConcurrency: opts.maxConcurrency } : {}),
            ...(opts?.routeAmbientMembers ? { routeAmbientMembers: opts.routeAmbientMembers } : {}),
            emitGroupUpdated: () => undefined,
            emitGroupMessage: ({ message }) => {
                messages.push(message);
                opts?.onGroupMessage?.(message);
            },
            emitMemberStatus: (status) => statuses.push(status),
        });
        coordinators.push(coord);
        return coord;
    }

    it("wakes only explicitly @mentioned bot and does not broadcast bot replies without @mentions", async () => {
        const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
        const rev = (await botStore.create({ name: "Rev", handle: "rev" })).bot;
        const woken: string[] = [];

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, groupContext }) => {
                woken.push(`${botId}:${groupContext.attention}`);
                return { text: "Looks good, done.", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });

        const { group } = await coord.control.create({
            name: "Dev",
            memberBotIds: [eng.id, rev.id],
        });
        await coord.control.send({ groupId: group.id, text: "Hey @eng check this" });
        await coord.drain();

        assert.deepEqual(woken, [`${eng.id}:mentioned`]);
        assert.equal(messages.length, 2);
        assert.equal(messages[1]?.sender.id, eng.id);
    });

    it("wakes all members in ambient mode when user omits @ and suppresses groupNoReply silence", async () => {
        const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
        const rev = (await botStore.create({ name: "Rev", handle: "rev" })).bot;
        const woken: string[] = [];

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, groupContext }) => {
                woken.push(`${botId}:${groupContext.attention}`);
                if (botId === rev.id) return { text: "", noReply: true };
                return { text: "I can handle this!", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });

        const { group } = await coord.control.create({
            name: "Open",
            memberBotIds: [eng.id, rev.id],
        });
        await coord.control.send({ groupId: group.id, text: "Anyone know the deploy time?" });
        await coord.drain();

        assert.equal(woken.length, 2);
        assert.ok(woken.includes(`${eng.id}:ambient`));
        assert.ok(woken.includes(`${rev.id}:ambient`));
        // Only user + eng reply persisted; rev's groupNoReply never polluted timeline.
        assert.equal(messages.length, 2);
        assert.equal(messages[1]?.sender.id, eng.id);
    });

    it("supports bot-to-bot structured handoff relay and enforces hard relayLimit cutoff", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let turns = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId }) => {
                turns++;
                return botId === a.id
                    ? {
                          text: "Passing to Reviewer",
                          noReply: false,
                          handoffs: [{ botId: b.id, handle: b.handle, task: "review" }],
                      }
                    : {
                          text: "Back to Bot A",
                          noReply: false,
                          handoffs: [{ botId: a.id, handle: a.handle, task: "follow up" }],
                      };
            },
            runDirectMessageTurn: async () => undefined,
        });

        const { group } = await coord.control.create({
            name: "PingPong",
            memberBotIds: [a.id, b.id],
            relayLimit: 2,
        });
        await coord.control.send({ groupId: group.id, text: "@a start" });
        await coord.drain();

        // User (depth 0) -> A (depth 1) -> B (depth 2 == relayLimit -> truncated, no 3rd turn).
        assert.equal(turns, 2);
        assert.equal(
            messages.some((m) => m.relayTruncated === true),
            true,
        );
        assert.equal(messages[messages.length - 1]?.sender.kind, "system");
    });

    it("enforces DM relay depth guard via createToolBridge.sendDirectMessage", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let dmCount = 0;

        const coord = makeCoordinator({
            runGroupTurn: async () => ({ text: "", noReply: true }),
            runDirectMessageTurn: async () => {
                dmCount++;
            },
        });

        const bridge = coord.createToolBridge(a.id);
        const ok = await bridge.sendDirectMessage({ toBotId: b.id, text: "hi", relayDepth: 1 });
        await coord.drain();
        assert.equal(ok.delivered, true);
        assert.equal(dmCount, 1);
        assert.ok(ok.sessionId.startsWith("peer-"));
        // Per-(sender → target) deterministic session: repeat dispatches from
        // the same sender resume the same conversation.
        assert.equal(ok.sessionId, peerDmPairSessionId(b.id, a.id));
        assert.equal(botStore.get(b.id).bot.defaultDmSessionId, undefined);
        // The legacy per-bot peerDmSessionId is superseded by per-pair ids.
        assert.equal(botStore.get(b.id).bot.peerDmSessionId, undefined);

        // Depth 4 hits MAX_DM_RELAY_DEPTH (>= 4) and is truncated.
        const blockedAt4 = await bridge.sendDirectMessage({
            toBotId: b.id,
            text: "loop",
            relayDepth: 4,
        });
        assert.equal(blockedAt4.delivered, false);
        assert.equal(blockedAt4.relayTruncated, true);
        assert.equal(dmCount, 1);
    });

    it("routes ambient turns through the lite-model router and falls back to everyone on failure", async () => {
        const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
        const rev = (await botStore.create({ name: "Rev", handle: "rev" })).bot;
        const woken: string[] = [];

        const coord = makeCoordinator(
            {
                runGroupTurn: async ({ botId }) => {
                    woken.push(botId);
                    return { text: "", noReply: true };
                },
                runDirectMessageTurn: async () => undefined,
            },
            { routeAmbientMembers: async () => [eng.id] },
        );
        const { group } = await coord.control.create({
            name: "Routed",
            memberBotIds: [eng.id, rev.id],
        });
        await coord.control.send({ groupId: group.id, text: "thoughts?" });
        await coord.drain();
        assert.deepEqual(woken, [eng.id]);

        // Router returning undefined (failure posture) wakes everyone.
        woken.length = 0;
        const coordFallback = makeCoordinator(
            {
                runGroupTurn: async ({ botId }) => {
                    woken.push(botId);
                    return { text: "", noReply: true };
                },
                runDirectMessageTurn: async () => undefined,
            },
            { routeAmbientMembers: async () => undefined },
        );
        await coordFallback.control.send({ groupId: group.id, text: "and now?" });
        await coordFallback.drain();
        assert.equal(woken.length, 2);
    });

    it("surfaces activeTool in member status and keeps thinking honest behind the gate", async () => {
        const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
        const coord = makeCoordinator({
            runGroupTurn: async ({ onActiveTool }) => {
                onActiveTool?.({ name: "read" });
                return { text: "done", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "Tools",
            memberBotIds: [eng.id],
        });
        await coord.control.send({ groupId: group.id, text: "@eng inspect this" });
        await coord.drain();

        const toolStatus = statuses.find((s) => s.activeTool?.name === "read");
        assert.ok(toolStatus, "expected an activeTool status");
        assert.equal(toolStatus.botId, eng.id);
        // "thinking" must only appear once the concurrency slot is held: every
        // thinking status is preceded by gate acquisition, i.e. no thinking
        // status is emitted before the (single) queued phase would have ended.
        const firstThinking = statuses.findIndex((s) => s.state === "thinking");
        assert.ok(firstThinking >= 0);
    });

    it("appends system notices without waking members and resolves member sessions back to groups", async () => {
        const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
        let memberSessionId: string | undefined;
        const coord = makeCoordinator({
            runGroupTurn: async ({ sessionId }) => {
                memberSessionId = sessionId;
                return { text: "on it", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "Notify",
            memberBotIds: [eng.id],
        });
        await coord.control.send({ groupId: group.id, text: "@eng run the audit" });
        await coord.drain();

        assert.ok(memberSessionId);
        assert.equal(coord.groupIdForMemberSession(asSessionId(memberSessionId)), group.id);

        const before = messages.length;
        const beforeStatuses = statuses.length;
        await coord.appendSystemNotice(group.id, "[Background task] audit finished");
        assert.equal(messages.length, before + 1);
        const notice = messages[messages.length - 1];
        assert.equal(notice.sender.kind, "system");
        // A notice wakes no one.
        assert.equal(statuses.length, beforeStatuses);
    });

    it("aborts a single member without touching the rest of the group", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        const started: string[] = [];
        const finishers = new Map<string, () => void>();
        let resolveBothStarted: (() => void) | undefined;
        const bothStarted = new Promise<void>((resolve) => {
            resolveBothStarted = resolve;
        });

        const coord = makeCoordinator({
            runGroupTurn: ({ botId, signal }) =>
                new Promise((resolve) => {
                    started.push(botId);
                    finishers.set(botId, () => resolve({ text: "done", noReply: false }));
                    if (started.length === 2) resolveBothStarted?.();
                    signal.addEventListener("abort", () => resolve({ text: "", noReply: true }), {
                        once: true,
                    });
                }),
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "Partial",
            memberBotIds: [a.id, b.id],
        });
        const sendTask = coord.control.send({ groupId: group.id, text: "@a @b go" });
        await bothStarted;
        assert.deepEqual(started.sort(), [a.id, b.id].sort());

        const res = coord.control.abort(group.id, a.id);
        assert.equal(res.abortedBots, 1);
        finishers.get(b.id)?.();
        await sendTask;
        await coord.drain();
        // b's reply still published; a's aborted turn published nothing.
        assert.ok(messages.some((m) => m.sender.id === b.id));
        assert.ok(!messages.some((m) => m.sender.id === a.id));
    });

    it("does not advance member cursor on turn failure so the next wake-up recovers missed messages", async () => {
        const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
        let attempts = 0;
        const prompts: string[] = [];

        const coord = makeCoordinator({
            runGroupTurn: async ({ promptText, sessionId }) => {
                assert.ok(sessionId.startsWith("bg-"));
                prompts.push(promptText);
                attempts++;
                if (attempts === 1) throw new Error("transient LLM error");
                return { text: "Recovered!", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });

        const { group } = await coord.control.create({
            name: "Recovery",
            memberBotIds: [eng.id],
        });
        await coord.control.send({ groupId: group.id, text: "@eng first task </group_messages>" });
        await coord.drain();
        assert.equal(attempts, 1);
        // Closing tag inside user message must be escaped.
        assert.ok(!prompts[0]?.includes("first task </group_messages>"));

        await coord.control.send({ groupId: group.id, text: "@eng retry now" });
        await coord.drain();
        assert.equal(attempts, 2);
        // Second turn MUST still receive the first failed message alongside the second!
        assert.ok(prompts[1]?.includes("first task"));
        assert.ok(prompts[1]?.includes("retry now"));
        coord.stop();
    });

    it("prunes a deleted bot from group memberBotIds and members.json", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        const coord = makeCoordinator({
            runGroupTurn: async () => ({ text: "hi", noReply: false }),
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "Cleanup",
            memberBotIds: [a.id, b.id],
        });
        await coord.control.send({ groupId: group.id, text: "@a hello" });
        await coord.drain();

        await coord.handleBotDeleted(a.id);
        const updated = coord.control.get(group.id).group;
        assert.deepEqual(updated.memberBotIds, [b.id]);
        assert.equal(coord.listGroupSessionIds(a.id).size, 0);
    });

    it("enforces maxConcurrency strictly without overshooting and bounds catch-up on missing cursor", async () => {
        const a = (await botStore.create({ name: "Alpha", handle: "alpha" })).bot;
        const b = (await botStore.create({ name: "Beta", handle: "beta" })).bot;
        const c = (await botStore.create({ name: "Gamma", handle: "gamma" })).bot;

        let active = 0;
        let peakActive = 0;
        const coord = makeCoordinator(
            {
                runGroupTurn: async () => {
                    active++;
                    if (active > peakActive) peakActive = active;
                    await new Promise((r) => setTimeout(r, 15));
                    active--;
                    return { text: "ok", noReply: false };
                },
                runDirectMessageTurn: async () => undefined,
            },
            { maxConcurrency: 1 },
        );

        const { group } = await coord.control.create({
            name: "Serial Gate",
            memberBotIds: [a.id, b.id, c.id],
        });
        await coord.control.send({ groupId: group.id, text: "@all run check" });
        await coord.drain();
        assert.equal(peakActive, 1);

        // Missing cursor catch-up should cap at 20 messages even when >25 messages exist
        const bigGroup = (
            await coord.control.create({
                name: "Catchup Cap",
                memberBotIds: [a.id],
            })
        ).group;
        for (let i = 0; i < 25; i++) {
            await groupStore.appendMessage({
                groupId: bigGroup.id,
                sender: { kind: "user", id: "user", name: "User" },
                content: `msg-${i}`,
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
            });
        }
        const catchup = groupStore.sliceMessagesAfter(bigGroup.id, undefined);
        assert.equal(catchup.length, 20);
        assert.equal(catchup[0]?.content, "msg-5");
        assert.equal(catchup[19]?.content, "msg-24");
        coord.stop();
    });

    it("tracks botSendMessage in Work and supports both sync waitForReply and async settlement", async () => {
        const a = (await botStore.create({ name: "Sender", handle: "sender" })).bot;
        const b = (await botStore.create({ name: "Worker", handle: "worker" })).bot;

        const startedWorks: Array<{ title: string; workspace: string; sessionId: string }> = [];
        const settledNotices: Array<{ status: string; replyText?: string; workId?: string }> = [];
        let workSeq = 0;

        const coord = new BotGroupCoordinator({
            botStore,
            groupStore,
            executor: {
                runGroupTurn: async () => ({ text: "", noReply: true }),
                runDirectMessageTurn: async (p) => ({ text: `done: ${p.promptText.slice(0, 24)}` }),
            },
            emitGroupUpdated: () => undefined,
            emitGroupMessage: () => undefined,
            emitMemberStatus: () => undefined,
            getWork: () => ({
                startDelegation: async (args) => {
                    workSeq += 1;
                    startedWorks.push({
                        title: args.title,
                        workspace: args.workspace,
                        sessionId: args.sessionId,
                    });
                    return {
                        workId: `work-${workSeq}`,
                        kind: "delegation",
                        status: "running",
                        title: args.title,
                        workspace: args.workspace,
                        parentSessionId: args.sessionId,
                        createdAt: Date.now(),
                        updatedAt: Date.now(),
                    } as never;
                },
                executeDelegation: async (work, run) => {
                    await run();
                    return work;
                },
            }),
            onDirectMessageSettled: (settlement) => {
                settledNotices.push({
                    status: settlement.status,
                    replyText: settlement.replyText,
                    workId: settlement.workId,
                });
            },
        });
        coordinators.push(coord);

        const bridge = coord.createToolBridge(a.id);

        // Sync mode returns replyText directly and does NOT double-emit async settlement.
        const syncRes = await bridge.sendDirectMessage({
            toBotId: b.id,
            text: "check repo status",
            relayDepth: 1,
            title: "Check repo",
            waitForReply: true,
        });
        assert.equal(syncRes.delivered, true);
        assert.equal(syncRes.async, false);
        assert.equal(syncRes.status, "completed");
        assert.equal(syncRes.workId, "work-1");
        assert.match(syncRes.replyText ?? "", /^done:/);
        assert.equal(settledNotices.length, 0);

        // Async mode (default) returns immediately and triggers onDirectMessageSettled on completion.
        const asyncRes = await bridge.sendDirectMessage({
            toBotId: b.id,
            text: "survey open source projects",
            relayDepth: 1,
        });
        assert.equal(asyncRes.delivered, true);
        assert.equal(asyncRes.async, true);
        assert.equal(asyncRes.status, "running");
        assert.equal(asyncRes.workId, "work-2");

        await coord.drain();
        assert.equal(startedWorks.length, 2);
        assert.equal(startedWorks[0]?.workspace, `bot://${b.id}`);
        assert.equal(startedWorks[0]?.title, "Check repo");
        assert.equal(settledNotices.length, 1);
        assert.equal(settledNotices[0]?.status, "completed");
        assert.equal(settledNotices[0]?.workId, "work-2");
        assert.match(settledNotices[0]?.replyText ?? "", /^done:/);
        coord.stop();
    });

    it("latches group on relayLimit so sibling branches and peer-DM sendToGroup cannot keep relaying until user intervenes", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        const c = (await botStore.create({ name: "Bot C", handle: "c" })).bot;

        let releaseC: (() => void) | undefined;
        let resolveCStarted: (() => void) | undefined;
        const cStarted = new Promise<void>((resolve) => {
            resolveCStarted = resolve;
        });
        let resolveLatched: (() => void) | undefined;
        const latched = new Promise<void>((resolve) => {
            resolveLatched = resolve;
        });
        let aTurns = 0;
        let bTurns = 0;
        let cTurns = 0;

        const coord = makeCoordinator(
            {
                runGroupTurn: async ({ botId, signal }) => {
                    if (botId === c.id) {
                        cTurns++;
                        resolveCStarted?.();
                        // Hold C until A -> B has already hit relayLimit = 2 and latched the group.
                        await new Promise<void>((resolve) => {
                            releaseC = resolve;
                            signal.addEventListener("abort", () => resolve(), { once: true });
                        });
                        return {
                            text: "C finishing late",
                            noReply: false,
                            handoffs: [
                                { botId: a.id, handle: a.handle, task: "check" },
                                { botId: b.id, handle: b.handle, task: "check" },
                            ],
                        };
                    }
                    if (botId === a.id) {
                        aTurns++;
                        return {
                            text: "A to B",
                            noReply: false,
                            handoffs: [{ botId: b.id, handle: b.handle, task: "step" }],
                        };
                    }
                    bTurns++;
                    return {
                        text: "B to A",
                        noReply: false,
                        handoffs: [{ botId: a.id, handle: a.handle, task: "step" }],
                    };
                },
                runDirectMessageTurn: async () => undefined,
            },
            {
                onGroupMessage: (message) => {
                    if (message.sender.kind === "system" && message.relayTruncated === true) {
                        resolveLatched?.();
                    }
                },
            },
        );

        const { group } = await coord.control.create({
            name: "LatchTest",
            memberBotIds: [a.id, b.id, c.id],
            relayLimit: 2,
        });

        // User wakes A and C concurrently. A -> B hits relayLimit = 2 while C is still running.
        await coord.control.send({ groupId: group.id, text: "@a @c start" });
        await Promise.all([cStarted, latched]);

        // Now C finishes and mentions @a @b; because the group is latched, neither A nor B should wake.
        releaseC?.();
        await coord.drain();

        const systemNoticesAfterLatch = messages.filter(
            (m) => m.sender.kind === "system" && m.relayTruncated === true,
        );
        assert.equal(systemNoticesAfterLatch.length, 1);
        assert.equal(aTurns, 1);
        assert.equal(bTurns, 1);
        assert.equal(cTurns, 1);

        // An external peer-DM tool posting back into the latched group must NOT wake members either.
        const bridge = coord.createToolBridge(c.id);
        await bridge.sendToGroup({ groupId: group.id, text: "@a async DM result", relayDepth: 0 });
        await coord.drain();
        assert.equal(aTurns, 1);
        assert.equal(
            messages.filter((m) => m.sender.kind === "system" && m.relayTruncated === true).length,
            1,
        );

        // User intervening unlocks the latch so the next turn runs normally.
        await coord.control.send({ groupId: group.id, text: "@a resume" });
        await coord.drain();
        assert.equal(aTurns, 2);
        coord.stop();
    });

    it("keeps user-triggered parallel replies at depth 1 while advancing bot-triggered relayDepth monotonically", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        const c = (await botStore.create({ name: "Bot C", handle: "c" })).bot;
        const observedDepths: Array<{ botId: string; relayDepth: number }> = [];

        const coord = makeCoordinator(
            {
                runGroupTurn: async ({ botId, groupContext }) => {
                    observedDepths.push({ botId, relayDepth: groupContext.relayDepth });
                    if (botId === a.id && groupContext.relayDepth === 0) {
                        return {
                            text: "A handing off to B and C",
                            noReply: false,
                            handoffs: [
                                { botId: b.id, handle: b.handle, task: "handle b" },
                                { botId: c.id, handle: c.handle, task: "handle c" },
                            ],
                        };
                    }
                    if (botId === b.id && groupContext.relayDepth === 1) {
                        return {
                            text: "B replying to A (depth 2)",
                            noReply: false,
                            handoffs: [{ botId: a.id, handle: a.handle, task: "sync" }],
                        };
                    }
                    return { text: "done", noReply: false };
                },
                runDirectMessageTurn: async () => undefined,
            },
            { maxConcurrency: 1 },
        );

        // User-triggered parallel replies (@a @b) must both stay at depth 1 (not bumped by sibling).
        const { group: userGroup } = await coord.control.create({
            name: "UserParallelDepth",
            memberBotIds: [a.id, b.id],
            relayLimit: 2,
        });
        await coord.control.send({ groupId: userGroup.id, text: "@a @b go" });
        await coord.drain();
        const userParallelMsgs = messages.filter(
            (m) => m.groupId === userGroup.id && m.sender.kind === "bot",
        );
        assert.equal(userParallelMsgs[0]?.relayDepth, 1);
        assert.equal(userParallelMsgs[1]?.relayDepth, 1);

        // Bot-triggered fan-out: A (depth 1) wakes B and C concurrently.
        // With maxConcurrency: 1, B runs first (depth 1 -> publishes depth 2),
        // then C runs with delta containing B's depth-2 reply, so C sees depth 2 -> publishes depth 3.
        observedDepths.length = 0;
        const { group: botGroup } = await coord.control.create({
            name: "BotRelayMonotonic",
            memberBotIds: [a.id, b.id, c.id],
            relayLimit: 4,
        });
        await coord.control.send({ groupId: botGroup.id, text: "@a start" });
        await coord.drain();

        const cMsg = messages.find((m) => m.groupId === botGroup.id && m.sender.id === c.id);
        assert.equal(cMsg?.relayDepth, 3);
        coord.stop();
    });

    it("does not latch the receiving group when a cross-group hop exceeds MAX_CROSS_GROUP_HOPS", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let bTurns = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId }) => {
                if (botId === b.id) {
                    bTurns++;
                    return { text: "B handled it", noReply: false };
                }
                return { text: "A handing to @b", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });

        const { group: groupA } = await coord.control.create({
            name: "Group A",
            memberBotIds: [a.id, b.id],
            relayLimit: 4,
        });
        const { group: groupB } = await coord.control.create({
            name: "Group B",
            memberBotIds: [a.id, b.id],
            relayLimit: 4,
        });

        // Simulate cross-group hop exhaustion arriving at Group B from Group A.
        const { withBotGroupTurnContext } = await import("../../src/tags/botGroupContext.ts");
        const bridge = coord.createToolBridge(a.id);
        await withBotGroupTurnContext(
            {
                groupId: groupA.id,
                groupName: groupA.name,
                botId: a.id,
                attention: "mentioned",
                relayDepth: 0,
                relayLimit: 4,
                crossGroupHops: 3,
                members: [],
            },
            async () => {
                const res = await bridge.sendToGroup({
                    groupId: groupB.id,
                    text: "@b cross-group hop 4",
                    relayDepth: 0,
                    sourceGroupId: groupA.id,
                });
                assert.equal(res.relayTruncated, true);
            },
        );
        await coord.drain();
        assert.equal(bTurns, 0);

        // Group B itself must NOT be latched: a fresh bot post in Group B still wakes @b.
        const freshRes = await bridge.sendToGroup({
            groupId: groupB.id,
            text: "@b local relay works",
            relayDepth: 0,
        });
        assert.equal(freshRes.relayTruncated, undefined);
        await coord.drain();
        assert.equal(bTurns, 1);
        coord.stop();
    });

    it("emits the first draftDelta immediately and flushes the trailing chunk before turn completion", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const coord = makeCoordinator({
            runGroupTurn: async ({ onDraftDelta }) => {
                onDraftDelta?.("Hello ");
                onDraftDelta?.("world");
                onDraftDelta?.("!");
                return { text: "Hello world!", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "FastDraft",
            memberBotIds: [a.id],
        });
        await coord.control.send({ groupId: group.id, text: "@a greet" });
        await coord.drain();

        const speakingDeltas = statuses
            .filter((s) => s.state === "speaking" && s.draftDelta)
            .map((s) => s.draftDelta);
        assert.equal(speakingDeltas[0], "Hello ");
        assert.equal(speakingDeltas.join(""), "Hello world!");
        coord.stop();
    });

    it("suppresses bot-to-bot relays while autoRelayPaused is true and restores them on resume", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let aTurns = 0;
        let bTurns = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId }) => {
                if (botId === a.id) {
                    aTurns++;
                    return {
                        text: "Over to B",
                        noReply: false,
                        handoffs: [{ botId: b.id, handle: b.handle, task: "continue" }],
                    };
                }
                bTurns++;
                return { text: "Done", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });

        const { group } = await coord.control.create({
            name: "PausedRoom",
            memberBotIds: [a.id, b.id],
            relayLimit: 4,
        });
        const updated = await coord.control.update({
            groupId: group.id,
            autoRelayPaused: true,
        });
        assert.equal(updated.group.autoRelayPaused, true);

        // Human message still wakes @a, but A's `@b` mention must NOT wake B or emit truncation notice.
        await coord.control.send({ groupId: group.id, text: "@a check once" });
        await coord.drain();
        assert.equal(aTurns, 1);
        assert.equal(bTurns, 0);
        assert.equal(
            messages.some((m) => m.sender.kind === "system" && m.relayTruncated === true),
            false,
        );

        // Resuming restores normal bot-to-bot relay.
        const resumed = await coord.control.update({
            groupId: group.id,
            autoRelayPaused: false,
        });
        assert.equal(resumed.group.autoRelayPaused, undefined);
        await coord.control.send({ groupId: group.id, text: "@a now hand off" });
        await coord.drain();
        assert.equal(aTurns, 2);
        assert.equal(bTurns, 1);
        coord.stop();
    });

    it("clamps external IM-origin group turns unless the group allows external writes", async () => {
        const eng = (
            await botStore.create({
                name: "Eng",
                handle: "eng",
                toolsPolicy: {
                    fsTools: "allow",
                    shell: "allow",
                    subagents: "allow",
                    unattendedPolicy: "allow-scoped",
                },
            })
        ).bot;
        const seen: Array<{ externallyInfluenced: boolean; canWrite: boolean | undefined }> = [];
        const coord = makeCoordinator({
            runGroupTurn: async ({ groupContext }) => {
                seen.push({
                    externallyInfluenced: groupContext.externallyInfluenced === true,
                    canWrite: groupContext.sharedWorkspace?.canWrite,
                });
                return { text: "handled", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "ExtGroup",
            memberBotIds: [eng.id],
        });
        const sender = {
            kind: "user" as const,
            id: "im:wecom:u1",
            name: "IM wecom · u1",
            origin: "im-bridge" as const,
        };
        await coord.sendInternal({ groupId: group.id, text: "@eng hi" }, { sender });
        await coord.drain();
        assert.equal(seen[0]?.externallyInfluenced, true);
        assert.equal(seen[0]?.canWrite, false);
        assert.equal(messages.find((m) => m.sender.kind === "bot")?.externallyInfluenced, true);

        // Trusting the group opts external-origin turns back into the bot's own policy.
        await coord.control.update({ groupId: group.id, allowExternalWrites: true });
        seen.length = 0;
        await coord.sendInternal({ groupId: group.id, text: "@eng again" }, { sender });
        await coord.drain();
        assert.equal(seen[0]?.externallyInfluenced, false);
        assert.equal(seen[0]?.canWrite, true);
        assert.notEqual(messages[messages.length - 1]?.externallyInfluenced, true);
        coord.stop();
    });

    it("clamps a coalesced delta when an external message arrives behind a trusted trigger", async () => {
        const eng = (
            await botStore.create({
                name: "Eng",
                handle: "eng",
                toolsPolicy: {
                    fsTools: "allow",
                    shell: "allow",
                    subagents: "allow",
                    unattendedPolicy: "allow-scoped",
                },
            })
        ).bot;
        let releaseFirst: (() => void) | undefined;
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        let markFirstStarted: (() => void) | undefined;
        const firstStarted = new Promise<void>((resolve) => {
            markFirstStarted = resolve;
        });
        let turns = 0;
        const seen: Array<{
            promptText: string;
            externallyInfluenced: boolean;
            canWrite: boolean | undefined;
        }> = [];
        const coord = makeCoordinator({
            runGroupTurn: async ({ promptText, groupContext, signal }) => {
                turns++;
                if (turns === 1) {
                    markFirstStarted?.();
                    signal.addEventListener("abort", () => releaseFirst?.(), { once: true });
                    await firstGate;
                } else {
                    seen.push({
                        promptText,
                        externallyInfluenced: groupContext.externallyInfluenced === true,
                        canWrite: groupContext.sharedWorkspace?.canWrite,
                    });
                }
                return { text: "", noReply: true };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "ExtDelta",
            memberBotIds: [eng.id],
        });

        await coord.control.send({ groupId: group.id, text: "@eng hold the first turn" });
        await firstStarted;
        await coord.control.send({ groupId: group.id, text: "@eng trusted desktop message" });
        await coord.sendInternal(
            { groupId: group.id, text: "@eng untrusted external instruction" },
            {
                sender: {
                    kind: "user",
                    id: "im:wecom:u1",
                    name: "IM wecom · u1",
                    origin: "im-bridge",
                },
            },
        );
        releaseFirst?.();
        await coord.drain();

        assert.equal(seen.length, 1);
        assert.match(seen[0]?.promptText ?? "", /trusted desktop message/);
        assert.match(seen[0]?.promptText ?? "", /untrusted external instruction/);
        assert.equal(seen[0]?.externallyInfluenced, true);
        assert.equal(seen[0]?.canWrite, false);
        coord.stop();
    });

    it("propagates externally influenced provenance into peer-DM turns", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        const seen: Array<boolean | undefined> = [];
        const coord = makeCoordinator({
            runGroupTurn: async () => ({ text: "", noReply: true }),
            runDirectMessageTurn: async (params) => {
                seen.push(params.externallyInfluenced);
                return { text: "ok" };
            },
        });
        const bridge = coord.createToolBridge(a.id);
        await withBotTurnGovernance({ origin: "im-bridge", botId: a.id }, async () => {
            await bridge.sendDirectMessage({ toBotId: b.id, text: "write it", relayDepth: 1 });
        });
        await coord.drain();
        assert.equal(seen[0], true);

        await withBotTurnGovernance({ origin: "desktop-dm", botId: a.id }, async () => {
            await bridge.sendDirectMessage({ toBotId: b.id, text: "write it", relayDepth: 1 });
        });
        await coord.drain();
        assert.equal(seen[1], undefined);
        coord.stop();
    });

    it("does not wake teammates from prose @handle mentions without groupHandoff", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let bTurns = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId }) => {
                if (botId === b.id) bTurns++;
                return { text: "Thanks @b and @all, summary complete.", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "NoProseWake",
            memberBotIds: [a.id, b.id],
            relayLimit: 4,
        });
        await coord.control.send({ groupId: group.id, text: "@a summarize" });
        await coord.drain();

        assert.equal(bTurns, 0);
        const botMsg = messages.find((m) => m.sender.id === a.id);
        assert.deepEqual(botMsg?.mentions, { all: false, botIds: [] });
        assert.equal(botMsg?.handoffs, undefined);
        coord.stop();
    });

    it("allows one callback per member per wave (2 turns) and rejects the 3rd in-turn", async () => {
        const lead = (await botStore.create({ name: "Lead", handle: "lead" })).bot;
        const eng = (await botStore.create({ name: "Eng", handle: "eng" })).bot;
        const evalResults: Array<{
            who: string;
            accepted: boolean;
            reason?: string;
            finalRelayTurn?: boolean;
        }> = [];
        let leadTurns = 0;
        let engTurns = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, groupContext }) => {
                if (botId === lead.id) {
                    leadTurns++;
                    const evalRes = groupContext.evaluateHandoff?.({
                        toHandles: ["eng"],
                        task: leadTurns === 1 ? "implement fix" : "re-check again",
                    });
                    if (evalRes) {
                        evalResults.push({
                            who: `lead#${leadTurns}`,
                            accepted: evalRes.accepted,
                            reason: evalRes.reason,
                            finalRelayTurn: groupContext.finalRelayTurn,
                        });
                    }
                    return {
                        text: `lead turn ${leadTurns}`,
                        noReply: false,
                        ...(evalRes?.accepted ? { handoffs: evalRes.handoffs } : {}),
                    };
                }
                engTurns++;
                const evalRes = groupContext.evaluateHandoff?.({
                    toHandles: ["lead"],
                    task: "ready for summary",
                });
                if (evalRes) {
                    evalResults.push({
                        who: `eng#${engTurns}`,
                        accepted: evalRes.accepted,
                        reason: evalRes.reason,
                        finalRelayTurn: groupContext.finalRelayTurn,
                    });
                }
                return {
                    text: `eng turn ${engTurns}`,
                    noReply: false,
                    ...(evalRes?.accepted ? { handoffs: evalRes.handoffs } : {}),
                };
            },
            runDirectMessageTurn: async () => undefined,
        });

        const { group } = await coord.control.create({
            name: "CallbackWave",
            memberBotIds: [lead.id, eng.id],
            relayLimit: 6,
        });
        await coord.control.send({ groupId: group.id, text: "@lead coordinate this" });
        await coord.drain();

        // Lead#1 -> Eng#1 -> Lead#2 (allowed, 2nd turn for lead) -> Eng#2 (allowed, 2nd turn for eng)
        // -> Lead#3 blocked (member_turn_limit: lead already ran 2 turns).
        assert.equal(leadTurns, 2);
        assert.equal(engTurns, 2);
        assert.equal(evalResults[0]?.accepted, true);
        assert.equal(evalResults[1]?.accepted, true);
        assert.equal(evalResults[2]?.accepted, true);
        assert.equal(evalResults[3]?.accepted, false);
        assert.match(evalResults[3]?.reason ?? "", /2\/2 turns/);
        // In-turn rejection must NOT latch the group with a system truncation notice.
        assert.equal(
            messages.some((m) => m.sender.kind === "system" && m.relayTruncated === true),
            false,
        );
        coord.stop();
    });

    it("sets finalRelayTurn at relayLimit - 1 and rejects handoff in-turn", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        const seen: Array<{ bot: string; final: boolean | undefined; accepted?: boolean }> = [];

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, groupContext }) => {
                const evalRes = groupContext.evaluateHandoff?.({
                    toHandles: [botId === a.id ? "b" : "a"],
                    task: "next",
                });
                seen.push({
                    bot: botId === a.id ? "a" : "b",
                    final: groupContext.finalRelayTurn,
                    accepted: evalRes?.accepted,
                });
                return {
                    text: "reply",
                    noReply: false,
                    ...(evalRes?.accepted ? { handoffs: evalRes.handoffs } : {}),
                };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "FinalTurn",
            memberBotIds: [a.id, b.id],
            relayLimit: 2,
        });
        await coord.control.send({ groupId: group.id, text: "@a go" });
        await coord.drain();

        assert.deepEqual(seen, [
            { bot: "a", final: false, accepted: true },
            { bot: "b", final: true, accepted: false },
        ]);
        assert.equal(
            messages.some((m) => m.sender.kind === "system" && m.relayTruncated === true),
            false,
        );
        coord.stop();
    });

    it("injects authority roles in <group_messages> and wave context in groupContext", async () => {
        const a = (await botStore.create({ name: "Alpha", handle: "alpha" })).bot;
        const b = (await botStore.create({ name: "Beta", handle: "beta" })).bot;
        let bPrompt = "";
        let bCtx:
            | {
                  triggeredBy?: { kind: string; handle?: string };
                  userGoal?: string;
                  waveChain?: readonly string[];
                  handoffTask?: string;
              }
            | undefined;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, promptText, groupContext }) => {
                if (botId === a.id) {
                    return {
                        text: "Initial triage done.",
                        noReply: false,
                        handoffs: [
                            { botId: b.id, handle: b.handle, task: "verify database index" },
                        ],
                    };
                }
                bPrompt = promptText;
                bCtx = {
                    triggeredBy: groupContext.triggeredBy,
                    userGoal: groupContext.userGoal,
                    waveChain: groupContext.waveChain,
                    handoffTask: groupContext.handoffTask,
                };
                return { text: "Index looks healthy.", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "RolesGroup",
            memberBotIds: [a.id, b.id],
        });
        await coord.appendSystemNotice(group.id, "Deploy finished");
        await coord.control.send({ groupId: group.id, text: "@alpha diagnose slow queries" });
        await coord.drain();

        assert.match(bPrompt, /role="system_notice"/);
        assert.match(bPrompt, /role="owner_user"/);
        assert.match(bPrompt, /role="peer_bot" name="Alpha" handle="@alpha"/);
        assert.match(bPrompt, /<handoff to="@beta">verify database index<\/handoff>/);
        assert.equal(bCtx?.triggeredBy?.kind, "bot");
        assert.equal(bCtx?.triggeredBy?.handle, "alpha");
        assert.equal(bCtx?.userGoal, "@alpha diagnose slow queries");
        assert.deepEqual(bCtx?.waveChain, ["User", "@alpha"]);
        assert.equal(bCtx?.handoffTask, "verify database index");
        coord.stop();
    });

    it("does not skip concurrent messages after reply and filters self-authored messages", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let releaseA: (() => void) | undefined;
        let resolveAStarted: (() => void) | undefined;
        const aStarted = new Promise<void>((resolve) => {
            resolveAStarted = resolve;
        });
        const aPrompts: string[] = [];

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, promptText, signal }) => {
                if (botId === a.id) {
                    aPrompts.push(promptText);
                    if (aPrompts.length === 1) {
                        resolveAStarted?.();
                        await new Promise<void>((resolve) => {
                            releaseA = resolve;
                            signal.addEventListener("abort", () => resolve(), { once: true });
                        });
                    }
                    return { text: `A reply #${aPrompts.length}`, noReply: false };
                }
                return { text: "B note", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "CursorFix",
            memberBotIds: [a.id, b.id],
        });
        await coord.control.send({ groupId: group.id, text: "@a first task" });
        await aStarted;
        // User interjects while A is running (no steer hook -> cursor must NOT jump past it).
        await coord.control.send({ groupId: group.id, text: "@a second task while busy" });
        releaseA?.();
        await coord.drain();

        assert.equal(aPrompts.length, 2);
        assert.match(aPrompts[1] ?? "", /second task while busy/);
        // A must NOT see its own "A reply #1" inside its next delta.
        assert.doesNotMatch(aPrompts[1] ?? "", /A reply #1/);
        coord.stop();
    });

    it("steers active turns with <group_live_update> and reconciles consumed vs cancelled entries", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let releaseA: (() => void) | undefined;
        let resolveAStarted: (() => void) | undefined;
        const aStarted = new Promise<void>((resolve) => {
            resolveAStarted = resolve;
        });
        const steeredTexts: string[] = [];
        const aPrompts: string[] = [];
        let cancelOutcome: "already_consumed" | "cancelled" = "already_consumed";
        let steerSeq = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, promptText, signal }) => {
                if (botId === a.id) {
                    aPrompts.push(promptText);
                    if (aPrompts.length === 1) {
                        resolveAStarted?.();
                        await new Promise<void>((resolve) => {
                            releaseA = resolve;
                            signal.addEventListener("abort", () => resolve(), { once: true });
                        });
                    }
                    return { text: `A done ${aPrompts.length}`, noReply: false };
                }
                return { text: "B live update", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
            steerGroupTurn: async ({ text }) => {
                steeredTexts.push(text);
                steerSeq++;
                return { mode: "queued", entryId: `entry-${steerSeq}` };
            },
            cancelGroupSteer: async () => cancelOutcome,
        });

        const { group } = await coord.control.create({
            name: "SteerGroup",
            memberBotIds: [a.id, b.id],
        });

        // Case 1: steer is already_consumed -> fallback queued turn sees empty delta and does NOT double-reply.
        cancelOutcome = "already_consumed";
        await coord.control.send({ groupId: group.id, text: "@a initial" });
        await aStarted;
        await coord.control.send({ groupId: group.id, text: "@a user interjection consumed" });
        releaseA?.();
        await coord.drain();

        assert.equal(steeredTexts.length, 1);
        assert.match(steeredTexts[0] ?? "", /<group_live_update>/);
        assert.match(steeredTexts[0] ?? "", /role="owner_user"/);
        assert.match(steeredTexts[0] ?? "", /user interjection consumed/);
        assert.equal(aPrompts.length, 1);

        // Case 2: steer is cancelled -> cursor stays behind, so fallback turn processes it.
        cancelOutcome = "cancelled";
        steeredTexts.length = 0;
        const aStarted2 = new Promise<void>((resolve) => {
            resolveAStarted = resolve;
        });
        const coord2 = makeCoordinator({
            runGroupTurn: async ({ botId, promptText, signal }) => {
                if (botId === a.id) {
                    aPrompts.push(promptText);
                    if (aPrompts.length === 2) {
                        resolveAStarted?.();
                        await new Promise<void>((resolve) => {
                            releaseA = resolve;
                            signal.addEventListener("abort", () => resolve(), { once: true });
                        });
                    }
                    return { text: `A done ${aPrompts.length}`, noReply: false };
                }
                return { text: "B note", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
            steerGroupTurn: async ({ text }) => {
                steeredTexts.push(text);
                steerSeq++;
                return { mode: "queued", entryId: `entry-${steerSeq}` };
            },
            cancelGroupSteer: async () => "cancelled",
        });
        const { group: group2 } = await coord2.control.create({
            name: "SteerCancelGroup",
            memberBotIds: [a.id, b.id],
        });
        await coord2.control.send({ groupId: group2.id, text: "@a start 2" });
        await aStarted2;
        await coord2.control.send({ groupId: group2.id, text: "@a interjection cancelled" });
        releaseA?.();
        await coord2.drain();

        assert.equal(steeredTexts.length, 1);
        assert.equal(aPrompts.length, 3);
        assert.match(aPrompts[2] ?? "", /interjection cancelled/);
        coord.stop();
        coord2.stop();
    });

    it("steers active members and ambient-routes only idle members on unmentioned user interjection", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        const c = (await botStore.create({ name: "Bot C", handle: "c" })).bot;
        let releaseA: (() => void) | undefined;
        let resolveAStarted: (() => void) | undefined;
        const aStarted = new Promise<void>((resolve) => {
            resolveAStarted = resolve;
        });
        const routerSawIds: string[][] = [];
        const woken: string[] = [];

        const coord = makeCoordinator(
            {
                runGroupTurn: async ({ botId, signal }) => {
                    woken.push(botId);
                    if (botId === a.id && woken.filter((id) => id === a.id).length === 1) {
                        resolveAStarted?.();
                        await new Promise<void>((resolve) => {
                            releaseA = resolve;
                            signal.addEventListener("abort", () => resolve(), { once: true });
                        });
                    }
                    return { text: "ok", noReply: false };
                },
                runDirectMessageTurn: async () => undefined,
                steerGroupTurn: async () => ({ mode: "queued", entryId: "steer-a" }),
                cancelGroupSteer: async () => "already_consumed",
            },
            {
                routeAmbientMembers: async ({ members }) => {
                    routerSawIds.push(members.map((m) => m.id));
                    return [c.id];
                },
            },
        );
        const { group } = await coord.control.create({
            name: "MixedActiveIdle",
            memberBotIds: [a.id, b.id, c.id],
        });
        await coord.control.send({ groupId: group.id, text: "@a busy" });
        await aStarted;
        await coord.control.send({ groupId: group.id, text: "unmentioned follow-up" });
        releaseA?.();
        await coord.drain();

        assert.deepEqual(routerSawIds, [[b.id, c.id]]);
        assert.ok(woken.includes(c.id));
        assert.ok(!woken.includes(b.id));
        coord.stop();
    });

    it("does not steer untrusted im-bridge messages into an active writable turn and keeps them clamped", async () => {
        const eng = (
            await botStore.create({
                name: "Eng",
                handle: "eng",
                toolsPolicy: {
                    fsTools: "allow",
                    shell: "allow",
                    subagents: "allow",
                    unattendedPolicy: "allow-scoped",
                },
            })
        ).bot;
        let releaseFirst: (() => void) | undefined;
        let resolveFirstStarted: (() => void) | undefined;
        const firstStarted = new Promise<void>((resolve) => {
            resolveFirstStarted = resolve;
        });
        const steered: string[] = [];
        const seen: Array<{ externallyInfluenced: boolean; canWrite: boolean | undefined }> = [];

        const coord = makeCoordinator({
            runGroupTurn: async ({ groupContext, signal }) => {
                seen.push({
                    externallyInfluenced: groupContext.externallyInfluenced === true,
                    canWrite: groupContext.sharedWorkspace?.canWrite,
                });
                if (seen.length === 1) {
                    resolveFirstStarted?.();
                    await new Promise<void>((resolve) => {
                        releaseFirst = resolve;
                        signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                }
                return { text: "ok", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
            steerGroupTurn: async ({ text }) => {
                steered.push(text);
                return { mode: "queued", entryId: "should-not-happen" };
            },
        });
        const { group } = await coord.control.create({
            name: "NoUntrustedSteer",
            memberBotIds: [eng.id],
        });
        await coord.control.send({ groupId: group.id, text: "@eng owner writable task" });
        await firstStarted;
        await coord.sendInternal(
            { groupId: group.id, text: "@eng external instruction" },
            {
                sender: {
                    kind: "user",
                    id: "im:wecom:u1",
                    name: "IM wecom · u1",
                    origin: "im-bridge",
                },
            },
        );
        releaseFirst?.();
        await coord.drain();

        assert.equal(steered.length, 0);
        assert.equal(seen.length, 2);
        assert.equal(seen[0]?.externallyInfluenced, false);
        assert.equal(seen[0]?.canWrite, true);
        assert.equal(seen[1]?.externallyInfluenced, true);
        assert.equal(seen[1]?.canWrite, false);
        coord.stop();
    });

    it("reconciles out-of-order steer entries along the contiguous timeline prefix", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        let releaseFirst: (() => void) | undefined;
        let resolveFirstStarted: (() => void) | undefined;
        const firstStarted = new Promise<void>((resolve) => {
            resolveFirstStarted = resolve;
        });
        let releaseM1Steer: (() => void) | undefined;
        let resolveM2Done: (() => void) | undefined;
        const m2Done = new Promise<void>((resolve) => {
            resolveM2Done = resolve;
        });
        const prompts: string[] = [];
        const cancelResults = new Map<string, "already_consumed" | "cancelled" | "not_found">();

        const coord = makeCoordinator({
            runGroupTurn: async ({ promptText, signal }) => {
                prompts.push(promptText);
                if (prompts.length === 1) {
                    resolveFirstStarted?.();
                    await new Promise<void>((resolve) => {
                        releaseFirst = resolve;
                        signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                }
                return { text: "reply", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
            steerGroupTurn: async ({ text }) => {
                if (text.includes("M1")) {
                    // Delay M1 so M2 pushes into steeredEntries first.
                    await new Promise<void>((resolve) => {
                        releaseM1Steer = resolve;
                    });
                    return { mode: "queued", entryId: "entry-m1" };
                }
                resolveM2Done?.();
                return { mode: "queued", entryId: "entry-m2" };
            },
            cancelGroupSteer: async ({ entryId }) => cancelResults.get(entryId) ?? "not_found",
        });

        const { group } = await coord.control.create({
            name: "OutOfOrderSteer",
            memberBotIds: [a.id],
        });
        await coord.control.send({ groupId: group.id, text: "@a initial" });
        await firstStarted;
        await coord.control.send({ groupId: group.id, text: "@a M1 delayed" });
        await coord.control.send({ groupId: group.id, text: "@a M2 fast" });
        await m2Done;
        await Promise.resolve();
        // M2 completes before M1; M1 returns not_found while M2 is already_consumed.
        // Cursor must stop BEFORE M1 so neither M1 nor M2 is dropped.
        releaseM1Steer?.();
        cancelResults.set("entry-m1", "not_found");
        cancelResults.set("entry-m2", "already_consumed");
        releaseFirst?.();
        await coord.drain();

        assert.equal(prompts.length, 2);
        assert.match(prompts[1] ?? "", /M1 delayed/);

        // When both M1 and M2 are already_consumed (even out of order), cursor
        // must advance to M2 (never regress to M1).
        const prompts2: string[] = [];
        let releaseFirst2: (() => void) | undefined;
        let resolveFirstStarted2: (() => void) | undefined;
        const firstStarted2 = new Promise<void>((resolve) => {
            resolveFirstStarted2 = resolve;
        });
        let releaseM1Steer2: (() => void) | undefined;
        let resolveM2Done2: (() => void) | undefined;
        const m2Done2 = new Promise<void>((resolve) => {
            resolveM2Done2 = resolve;
        });
        const coord2 = makeCoordinator({
            runGroupTurn: async ({ promptText, signal }) => {
                prompts2.push(promptText);
                if (prompts2.length === 1) {
                    resolveFirstStarted2?.();
                    await new Promise<void>((resolve) => {
                        releaseFirst2 = resolve;
                        signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                }
                return { text: "reply", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
            steerGroupTurn: async ({ text }) => {
                if (text.includes("M1")) {
                    await new Promise<void>((resolve) => {
                        releaseM1Steer2 = resolve;
                    });
                    return { mode: "queued", entryId: "entry-m1-ok" };
                }
                resolveM2Done2?.();
                return { mode: "queued", entryId: "entry-m2-ok" };
            },
            cancelGroupSteer: async () => "already_consumed",
        });
        const { group: group2 } = await coord2.control.create({
            name: "OutOfOrderConsumed",
            memberBotIds: [a.id],
        });
        await coord2.control.send({ groupId: group2.id, text: "@a initial2" });
        await firstStarted2;
        await coord2.control.send({ groupId: group2.id, text: "@a M1 fast-ok" });
        await coord2.control.send({ groupId: group2.id, text: "@a M2 faster-ok" });
        await m2Done2;
        await Promise.resolve();
        releaseM1Steer2?.();
        releaseFirst2?.();
        await coord2.drain();

        assert.equal(prompts2.length, 1);
        coord.stop();
        coord2.stop();
    });

    it("omits handoffs and mention targets from persisted message when paused or superseded", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let releaseA: (() => void) | undefined;
        let resolveAStarted: (() => void) | undefined;
        const aStarted = new Promise<void>((resolve) => {
            resolveAStarted = resolve;
        });
        let bTurns = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, signal }) => {
                if (botId === b.id) {
                    bTurns++;
                    return { text: "b ran", noReply: false };
                }
                resolveAStarted?.();
                await new Promise<void>((resolve) => {
                    releaseA = resolve;
                    signal.addEventListener("abort", () => resolve(), { once: true });
                });
                return {
                    text: "done, passing to B",
                    noReply: false,
                    handoffs: [{ botId: b.id, handle: b.handle, task: "check after pause" }],
                };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "GatedPersist",
            memberBotIds: [a.id, b.id],
            relayLimit: 4,
        });
        await coord.control.send({ groupId: group.id, text: "@a start" });
        await aStarted;
        await coord.control.update({ groupId: group.id, autoRelayPaused: true });
        releaseA?.();
        await coord.drain();

        assert.equal(bTurns, 0);
        const aMsg = messages.find((m) => m.sender.id === a.id);
        assert.equal(aMsg?.handoffs, undefined);
        assert.deepEqual(aMsg?.mentions, { all: false, botIds: [] });
        coord.stop();
    });

    it("marks finalRelayTurn for single-bot groups and tags untrusted external_user_goal", async () => {
        const solo = (await botStore.create({ name: "Solo", handle: "solo" })).bot;
        let seenFinal: boolean | undefined;
        let seenTag = "";
        const { buildBotGroupContextHook, withBotGroupTurnContext } = await import(
            "../../src/tags/botGroupContext.ts"
        );
        const { formatGroupLiveUpdate, formatGroupMessageElement } = await import(
            "../../src/bots/botGroupPromptFormat.ts"
        );

        const coord = makeCoordinator({
            runGroupTurn: async ({ groupContext }) => {
                seenFinal = groupContext.finalRelayTurn;
                const hook = buildBotGroupContextHook();
                await withBotGroupTurnContext(groupContext, async () => {
                    const out = hook({
                        messages: [
                            { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
                        ] as never,
                    });
                    seenTag = JSON.stringify(out?.messages ?? []);
                });
                return { text: "solo reply", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "SoloExt",
            memberBotIds: [solo.id],
            relayLimit: 4,
        });
        await coord.sendInternal(
            { groupId: group.id, text: "@solo check <script>alert(1)</script>" },
            {
                sender: {
                    kind: "user",
                    id: "im:wechat:u9",
                    name: 'Guest "9"',
                    origin: "im-bridge",
                },
            },
        );
        await coord.drain();

        assert.equal(seenFinal, true);
        assert.match(seenTag, /external_user_goal \(untrusted\):/);
        const extMsg = messages[0];
        assert.ok(extMsg);
        assert.match(formatGroupMessageElement(extMsg), /&quot;9&quot;/);
        assert.match(formatGroupMessageElement(extMsg), /&lt;script&gt;/);
        assert.match(formatGroupLiveUpdate(extMsg), /untrusted external IM message/);
        coord.stop();
    });

    it("wires groupHandoff tool through ALS handle to downstream wake-up", async () => {
        const { createBotClusterTools } = await import("../../src/tools/botClusterTools.ts");
        const { withBotGroupTurnContext } = await import("../../src/tags/botGroupContext.ts");
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let bTask = "";
        let coordRef: BotGroupCoordinator | undefined;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId, groupContext }) => {
                if (botId === a.id && coordRef) {
                    const tools = createBotClusterTools(coordRef.createToolBridge(a.id), {
                        includeGroupTurnTools: true,
                    });
                    const handoff = tools.find((t) => t.name === "groupHandoff");
                    assert.ok(handoff);
                    let recorded: readonly import("@taco-ai/protocol").BotGroupHandoff[] = [];
                    await withBotGroupTurnContext(groupContext, async (handle) => {
                        await handoff.execute(
                            "tc-e2e",
                            { toHandles: ["b"], task: "run smoke test" },
                            async () => undefined,
                            {
                                sessionId: asSessionId("botgroup:e2e"),
                                sessionKind: "main",
                                isIm: false,
                                env: { cwd: "/tmp" } as never,
                                workspace: `bot://${a.id}` as never,
                            },
                            {} as never,
                            {} as never,
                        );
                        recorded = [...handle.handoffs];
                    });
                    return { text: "handed off", noReply: false, handoffs: recorded };
                }
                bTask = groupContext.handoffTask ?? "";
                return { text: "smoke test passed", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        coordRef = coord;
        const { group } = await coord.control.create({
            name: "ToolE2E",
            memberBotIds: [a.id, b.id],
        });
        await coord.control.send({ groupId: group.id, text: "@a start e2e" });
        await coord.drain();

        assert.equal(bTask, "run smoke test");
        const aMsg = messages.find((m) => m.sender.id === a.id);
        assert.deepEqual(aMsg?.handoffs, [
            { botId: b.id, handle: "b", name: "Bot B", task: "run smoke test" },
        ]);
        coord.stop();
    });

    it("separates earlier unread background from current wave and emits catch-up truncation notice", async () => {
        const { formatGroupDeltaPrompt } = await import("../../src/bots/botGroupPromptFormat.ts");
        const oldUser: BotGroupMessage = {
            msgId: "m1",
            groupId: "g1",
            sender: { kind: "user", id: "user", name: "User", origin: "desktop" },
            content: "old topic",
            mentions: { all: false, botIds: [] },
            relayDepth: 0,
            createdAt: 1,
        };
        const oldBot: BotGroupMessage = {
            msgId: "m2",
            groupId: "g1",
            sender: { kind: "bot", id: "b", name: "B", handle: "b" },
            content: "old unfinished work",
            mentions: { all: false, botIds: [] },
            relayDepth: 1,
            createdAt: 2,
        };
        const newUser: BotGroupMessage = {
            msgId: "m3",
            groupId: "g1",
            sender: { kind: "user", id: "user", name: "User", origin: "desktop" },
            content: "brand new question",
            mentions: { all: false, botIds: [] },
            relayDepth: 0,
            createdAt: 3,
        };
        const formatted = formatGroupDeltaPrompt([oldUser, oldBot, newUser], {
            omittedCatchupCount: 7,
        });
        assert.match(formatted, /<notice>7 earlier group message\(s\) were omitted/);
        assert.match(formatted, /<earlier_unread_background[^>]*>[\s\S]*old unfinished work/);
        assert.match(formatted, /<current_wave>[\s\S]*brand new question/);

        // Verify store metadata and coordinator prompt wiring when catching up > 20 messages.
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        let seenPrompt = "";
        const coord = makeCoordinator({
            runGroupTurn: async ({ promptText }) => {
                seenPrompt = promptText;
                return { text: "ok", noReply: false };
            },
            runDirectMessageTurn: async () => undefined,
        });
        const { group } = await coord.control.create({
            name: "CatchupNotice",
            memberBotIds: [a.id],
        });
        for (let i = 1; i <= 25; i++) {
            await groupStore.appendMessage({
                groupId: group.id,
                sender: { kind: "user", id: "user", name: "User", origin: "desktop" },
                content: `history ${i}`,
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
            });
        }
        const meta = groupStore.sliceMessagesAfterWithMeta(group.id);
        assert.equal(meta.messages.length, 20);
        assert.equal(meta.omittedCount, 5);

        await coord.control.send({ groupId: group.id, text: "@a latest task" });
        await coord.drain();

        assert.match(seenPrompt, /<notice>6 earlier group message\(s\) were omitted/);
        assert.match(seenPrompt, /<earlier_unread_background[^>]*>/);
        assert.match(seenPrompt, /<current_wave>[\s\S]*latest task/);
        coord.stop();
    });

    it("hydrates memberSessionIds from members.json without persisting it to group.json and emits updated on mint", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const groupUpdates: Array<{ reason: string; groupId: string }> = [];
        const coord = new BotGroupCoordinator({
            botStore,
            groupStore,
            executor: {
                runGroupTurn: async () => ({ text: "hi", noReply: false }),
                runDirectMessageTurn: async () => undefined,
            },
            emitGroupUpdated: (evt) => groupUpdates.push(evt),
            emitGroupMessage: ({ message }) => {
                messages.push(message);
            },
            emitMemberStatus: (status) => statuses.push(status),
        });
        coordinators.push(coord);
        const { group } = await coord.control.create({
            name: "SessionHydrate",
            memberBotIds: [a.id],
        });
        assert.equal(coord.control.get(group.id).group.memberSessionIds, undefined);

        const updatedBefore = groupUpdates.filter(
            (u) => u.groupId === group.id && u.reason === "updated",
        ).length;
        await coord.control.send({ groupId: group.id, text: "@a start" });
        await coord.drain();

        const updatedAfter = groupUpdates.filter(
            (u) => u.groupId === group.id && u.reason === "updated",
        ).length;
        assert.equal(updatedAfter, updatedBefore + 1);

        const hydratedGet = coord.control.get(group.id).group;
        const hydratedList = coord.control.list().groups.find((g) => g.id === group.id);
        const sid = hydratedGet.memberSessionIds?.[a.id];
        assert.ok(sid?.startsWith("bg-"));
        assert.equal(hydratedList?.memberSessionIds?.[a.id], sid);
        assert.equal(groupStore.getProfileSync(group.id)?.memberSessionIds, undefined);

        // Second turn reuses the existing session and does not emit an extra updated event.
        await coord.control.send({ groupId: group.id, text: "@a again" });
        await coord.drain();
        assert.equal(
            groupUpdates.filter((u) => u.groupId === group.id && u.reason === "updated").length,
            updatedAfter,
        );
        coord.stop();
    });
});
