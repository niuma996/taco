import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asSessionId, type BotProfile, makeBotCwd } from "@taco-ai/protocol";
import { fetchLegacyBotDmActivity, pickMostActiveBot } from "../../src/lib/botNavigation.ts";
import { createEmptyWorkspace } from "../../src/lib/chat/workspaceReducer.ts";
import type { TacoClient } from "../../src/lib/clients/tacoClient.ts";

function makeBot(id: string, overrides: Partial<BotProfile> = {}): BotProfile {
    return {
        id,
        name: id,
        handle: id,
        description: "",
        toolsPolicy: { fsTools: "allow", shell: "allow", subagents: "allow" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    };
}

describe("pickMostActiveBot", () => {
    it("selects the bot with the newest verified main DM activity", () => {
        const bots = [
            makeBot("alpha", { defaultDmSessionId: asSessionId("dm-a"), updatedAt: 999_999 }),
            makeBot("beta", { defaultDmSessionId: asSessionId("dm-b"), updatedAt: 1 }),
            makeBot("gamma", { updatedAt: 9_999_999 }),
        ];
        const picked = pickMostActiveBot(bots, { alpha: 100, beta: 200, gamma: 5_000 });
        assert.deepEqual(picked, { bot: bots[1], existingDmSessionId: asSessionId("dm-b") });
    });

    it("breaks ties by existing bot list order", () => {
        const bots = [
            makeBot("first", { defaultDmSessionId: asSessionId("dm-1") }),
            makeBot("second", { defaultDmSessionId: asSessionId("dm-2") }),
        ];
        const picked = pickMostActiveBot(bots, { first: 500, second: 500 });
        assert.deepEqual(picked, { bot: bots[0], existingDmSessionId: asSessionId("dm-1") });
    });

    it("falls back to bots[0] with undefined existingDmSessionId when no main DM activity exists", () => {
        const bots = [makeBot("first"), makeBot("second")];
        const picked = pickMostActiveBot(bots, {});
        assert.deepEqual(picked, { bot: bots[0], existingDmSessionId: undefined });
        assert.equal(pickMostActiveBot([], {}), null);
    });
});

describe("fetchLegacyBotDmActivity", () => {
    it("queries with full:true, bounded concurrency, ignores non-DM sessions, and tolerates partial failures", async () => {
        const bots = [
            makeBot("cached", { defaultDmSessionId: asSessionId("dm-cached") }),
            makeBot("ok", { defaultDmSessionId: asSessionId("dm-ok") }),
            makeBot("fail", { defaultDmSessionId: asSessionId("dm-fail") }),
            makeBot("noise", { defaultDmSessionId: asSessionId("missing-dm") }),
        ];

        const cachedWs = createEmptyWorkspace(makeBotCwd("cached"));
        cachedWs.sessions = [
            {
                id: "dm-cached",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-02T00:00:00.000Z",
            },
        ];

        let inFlight = 0;
        let maxInFlight = 0;
        const calls: Array<{ workspace: string; full?: boolean }> = [];
        const client: Pick<TacoClient, "sessionList"> = {
            sessionList: async (params) => {
                calls.push({ workspace: params.workspace, full: params.full });
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                await new Promise((r) => setTimeout(r, 5));
                inFlight -= 1;
                if (params.workspace === makeBotCwd("fail")) {
                    throw new Error("bot read failed");
                }
                if (params.workspace === makeBotCwd("ok")) {
                    return {
                        workspace: params.workspace,
                        sessions: [
                            {
                                id: asSessionId("sched-1"),
                                cwd: params.workspace,
                                filePath: "/tmp/sched-1.jsonl",
                                createdAt: "2026-12-01T00:00:00.000Z",
                                updatedAt: "2026-12-01T00:00:00.000Z",
                                kind: "main",
                            },
                            {
                                id: asSessionId("dm-ok"),
                                cwd: params.workspace,
                                filePath: "/tmp/dm-ok.jsonl",
                                createdAt: "2026-01-01T00:00:00.000Z",
                                updatedAt: "2026-01-03T00:00:00.000Z",
                                kind: "main",
                            },
                        ],
                        total: 2,
                    };
                }
                return {
                    workspace: params.workspace,
                    sessions: [
                        {
                            id: asSessionId("im-bridge-1"),
                            cwd: params.workspace,
                            filePath: "/tmp/im-bridge-1.jsonl",
                            createdAt: "2026-12-01T00:00:00.000Z",
                            updatedAt: "2026-12-01T00:00:00.000Z",
                            kind: "main",
                        },
                    ],
                    total: 1,
                };
            },
        };

        const res = await fetchLegacyBotDmActivity(
            client,
            bots,
            { [makeBotCwd("cached")]: cachedWs },
            () => true,
            2,
        );

        assert.equal(
            calls.every((call) => call.full === true),
            true,
        );
        assert.equal(
            calls.some((call) => call.workspace === makeBotCwd("cached")),
            false,
        );
        assert.ok(maxInFlight <= 2);
        assert.equal(res.failedCount, 1);
        assert.equal(res.activityByBotId.cached, Date.parse("2026-01-02T00:00:00.000Z"));
        assert.equal(res.activityByBotId.ok, Date.parse("2026-01-03T00:00:00.000Z"));
        assert.equal(res.activityByBotId.noise, undefined);
    });

    it("throws when all remote queries fail", async () => {
        const bots = [
            makeBot("a", { defaultDmSessionId: asSessionId("dm-a") }),
            makeBot("b", { defaultDmSessionId: asSessionId("dm-b") }),
        ];
        const client: Pick<TacoClient, "sessionList"> = {
            sessionList: async () => {
                throw new Error("network down");
            },
        };

        await assert.rejects(
            () => fetchLegacyBotDmActivity(client, bots, {}, () => true),
            /network down/,
        );
    });
});
