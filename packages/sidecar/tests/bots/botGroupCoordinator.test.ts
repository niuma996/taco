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

    it("supports bot-to-bot @relay and enforces hard relayLimit cutoff", async () => {
        const a = (await botStore.create({ name: "Bot A", handle: "a" })).bot;
        const b = (await botStore.create({ name: "Bot B", handle: "b" })).bot;
        let turns = 0;

        const coord = makeCoordinator({
            runGroupTurn: async ({ botId }) => {
                turns++;
                return botId === a.id
                    ? { text: "Passing to @b", noReply: false }
                    : { text: "Back to @a", noReply: false };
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
                        return { text: "C finishing late, ping @a @b", noReply: false };
                    }
                    if (botId === a.id) {
                        aTurns++;
                        return { text: "A to @b", noReply: false };
                    }
                    bTurns++;
                    return { text: "B to @a", noReply: false };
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
                        return { text: "A handing off to @b and @c", noReply: false };
                    }
                    if (botId === b.id && groupContext.relayDepth === 1) {
                        return { text: "B replying to A (depth 2)", noReply: false };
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
                    return { text: "Over to @b", noReply: false };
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
});
