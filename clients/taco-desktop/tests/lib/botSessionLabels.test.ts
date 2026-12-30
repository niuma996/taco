import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    asSessionId,
    asWorkspaceId,
    type BotGroupProfile,
    type BotProfile,
} from "@taco-ai/protocol";
import { classifyBotSession, describeBotSession } from "../../src/lib/botSessionLabels.ts";

const BOTS: BotProfile[] = [
    {
        id: "master",
        name: "Master",
        handle: "master",
        description: "",
        toolsPolicy: { fsTools: "allow", shell: "allow", subagents: "allow" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
    },
    {
        id: "research",
        name: "Research Analyst",
        handle: "research",
        description: "",
        toolsPolicy: { fsTools: "read-only", shell: "deny", subagents: "allow" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
    },
];

const GROUPS: BotGroupProfile[] = [
    {
        id: "squad",
        name: "Taco Squad",
        description: "",
        memberBotIds: ["master", "research"],
        relayLimit: 6,
        memberSessionIds: {
            research: asSessionId("bg-squad-research"),
        },
        createdAt: 1,
        updatedAt: 1,
    },
];

function entry(id: string, name?: string) {
    return {
        id: asSessionId(id),
        cwd: asWorkspaceId("bot://research"),
        filePath: `/tmp/${id}.jsonl`,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T01:00:00.000Z",
        kind: "main" as const,
        ...(name ? { name } : {}),
    };
}

describe("botSessionLabels", () => {
    it("classifies session ids by prefix and known group member session ids", () => {
        assert.equal(classifyBotSession("bg-123"), "group");
        assert.equal(classifyBotSession("peer-research-master"), "peer");
        assert.equal(classifyBotSession("im-bridge-wecom-1"), "im");
        assert.equal(classifyBotSession("sched-daily"), "scheduled");
        assert.equal(classifyBotSession("01a25184-355b"), "direct");
        assert.equal(
            classifyBotSession("legacy-group-sid", new Set(["legacy-group-sid"])),
            "group",
        );

        const legacyGroup: BotGroupProfile = {
            ...(GROUPS[0] as BotGroupProfile),
            id: "legacy",
            name: "Legacy Group",
            memberSessionIds: { research: asSessionId("legacy-group-sid") },
        };
        const described = describeBotSession({
            entry: entry("legacy-group-sid"),
            botId: "research",
            bots: BOTS,
            groups: [legacyGroup],
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(described.tab, "group");
        assert.equal(described.label, "Legacy Group");
        assert.equal(described.groupId, "legacy");
        assert.equal(described.sourceKind, "group");
    });

    it("labels known and deleted group chat sessions", () => {
        const known = describeBotSession({
            entry: entry("bg-squad-research"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(known.tab, "group");
        assert.equal(known.label, "Taco Squad");
        assert.equal(known.groupId, "squad");
        assert.equal(known.sourceKind, "group");

        const deleted = describeBotSession({
            entry: entry("bg-gone-1"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(deleted.tab, "group");
        assert.equal(deleted.label, "Archived group");
        assert.equal(deleted.sourceKind, "group");
        assert.equal(deleted.groupId, undefined);

        const loading = describeBotSession({
            entry: entry("bg-squad-research"),
            botId: "research",
            bots: BOTS,
            groups: [],
            groupsSettled: false,
            fallbackGroupLabel: "Group chats",
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(loading.tab, "group");
        assert.equal(loading.label, "Group chats");
        assert.equal(loading.groupId, undefined);
    });

    it("labels peer bot pairs, workspace callers, and legacy peer uuids", () => {
        const pair = describeBotSession({
            entry: entry("peer-research-master", "Vector DB comparison"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(pair.tab, "peer");
        assert.equal(pair.label, "@master");
        assert.equal(pair.sublabel, "Vector DB comparison");
        assert.equal(pair.sourceBotHandle, "master");
        assert.equal(pair.sourceKind, "bot");

        const caller = describeBotSession({
            entry: entry("peer-research-caller-deadbeef01234567", "Code review"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(caller.tab, "peer");
        assert.equal(caller.label, "Workspace request");
        assert.equal(caller.sublabel, "Code review");
        assert.equal(caller.sourceKind, "workspace");

        const legacy = describeBotSession({
            entry: entry("peer-01a25bfc-cdc3-75bf-8aa7-2e4c5608309a", "Legacy task"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(legacy.tab, "peer");
        assert.equal(legacy.label, "Legacy task");
        assert.equal(legacy.sourceKind, "peer");
    });

    it("labels im, scheduled, and direct sessions", () => {
        const im = describeBotSession({
            entry: entry("im-bridge-1", "WeCom Chat"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(im.tab, "im");
        assert.equal(im.label, "WeCom Chat");
        assert.equal(im.sourceKind, "im");

        const sched = describeBotSession({
            entry: entry("sched-1", "Weekly Digest"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(sched.tab, "scheduled");
        assert.equal(sched.label, "Weekly Digest");
        assert.equal(sched.sourceKind, "scheduled");

        const direct = describeBotSession({
            entry: entry("01a25184-355b", "Direct Chat"),
            botId: "research",
            bots: BOTS,
            groups: GROUPS,
            externalCallerLabel: "Workspace request",
            deletedGroupLabel: "Archived group",
        });
        assert.equal(direct.tab, "direct");
        assert.equal(direct.label, "Direct Chat");
    });
});
