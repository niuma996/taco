/**
 * Ambient router: one cheap lite-model call picks 0–2 members for an
 * unmentioned group turn; every failure mode falls back to "wake everyone".
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BotGroupMessage, BotGroupProfile, BotProfile } from "@taco-ai/protocol";
import {
    parseRouterPicks,
    routeAmbientMembersWithLiteModel,
} from "../../src/bots/ambientRouter.ts";
import type { AssistantMessage } from "../../src/runtime/pi/types.ts";

const group: BotGroupProfile = {
    id: "g1",
    name: "Dev",
    description: "Engineering chatter",
    memberBotIds: ["eng", "rev"],
    relayLimit: 4,
    createdAt: 0,
    updatedAt: 0,
};

const members = [
    {
        id: "eng",
        name: "Eng",
        handle: "eng",
        description: "Builds things",
        toolsPolicy: { fsTools: "allow", shell: "allow", subagents: "allow" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 0,
        updatedAt: 0,
    },
    {
        id: "rev",
        name: "Rev",
        handle: "rev",
        description: "Reviews prose",
        toolsPolicy: { fsTools: "read-only", shell: "deny", subagents: "deny" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 0,
        updatedAt: 0,
    },
] as unknown as BotProfile[];

const recentMessages = [
    {
        msgId: "m1",
        groupId: "g1",
        sender: { kind: "user", id: "user", name: "User" },
        content: "can someone check the deploy script?",
        mentions: { all: false, botIds: [] },
        relayDepth: 0,
        createdAt: 1,
    },
] as unknown as BotGroupMessage[];

function fakeModels(replyText: string | undefined) {
    return {
        completeSimple: async () =>
            ({
                role: "assistant",
                content: replyText !== undefined ? [{ type: "text", text: replyText }] : [],
                stopReason: replyText === undefined ? "error" : "stop",
            }) as AssistantMessage,
        getModel: () => undefined,
    } as never;
}

describe("parseRouterPicks", () => {
    it("maps handles to member ids, capped at two picks", () => {
        assert.deepEqual(parseRouterPicks('{"respond":["@eng","rev","eng"]}', members), [
            "eng",
            "rev",
        ]);
        assert.deepEqual(parseRouterPicks('{"respond":[]}', members), []);
        assert.deepEqual(parseRouterPicks("no json at all", members), []);
        assert.deepEqual(parseRouterPicks('{"respond":["ghost","eng"]}', members), ["eng"]);
    });
});

describe("routeAmbientMembersWithLiteModel", () => {
    it("returns undefined on provider errors (fallback posture)", async () => {
        const picks = await routeAmbientMembersWithLiteModel(fakeModels(undefined), {
            group,
            members,
            recentMessages,
        });
        assert.equal(picks, undefined);
    });
});
