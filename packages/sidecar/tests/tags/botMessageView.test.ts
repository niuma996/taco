import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asSessionId, type BotGroupMessage } from "@taco-ai/protocol";
import { viewUserContent } from "../../src/attachments/userMessageView.ts";
import {
    formatDelegationGroupNotice,
    formatDelegationSettlementNotice,
} from "../../src/bots/botDelegationService.ts";
import {
    formatGroupDeltaPrompt,
    formatGroupLiveUpdate,
} from "../../src/bots/botGroupPromptFormat.ts";
import { toSessionRuntimeSnapshot } from "../../src/runtime/harness/sessionRuntimeSnapshot.ts";
import { formatPeerDmSettlementNotice } from "../../src/server/botNoticeFormatters.ts";
import { tagWrap } from "../../src/tags/builder.ts";
import { promptTitle } from "../../src/tags/policy/visibility.ts";

describe("botMessageView & tag visibility pipeline", () => {
    it("strips bot_direct_message, im_bridge_inbound, and bot_delegation headers with clean boundaries", () => {
        const dm = `${tagWrap("bot_direct_message", "From: Master (@master)", { from_kind: "bot", from_name: "Master", from_handle: "master" })}\n\nHello researcher`;
        assert.equal(viewUserContent(dm).content, "Hello researcher");
        assert.equal(promptTitle(dm), "Hello researcher");

        const im = `${tagWrap("im_bridge_inbound", "channelId: wecom\nReply directly.")}\n\nCheck status`;
        assert.equal(viewUserContent(im).content, "Check status");
        assert.equal(promptTitle(im), "Check status");

        const del = `${tagWrap("bot_delegation", "Delegated by bot: Master (@master)")}\n\nFix bug`;
        assert.equal(viewUserContent(del).content, "Fix bug");
        assert.equal(promptTitle(del), "Fix bug");
    });

    it("hides bot_delegation_result and peer bot_dispatch_result completely", () => {
        const delNotice = formatDelegationSettlementNotice({
            workId: "w-1",
            workspace: "/tmp/repo",
            sessionId: asSessionId("s-1"),
            status: "completed",
            background: true,
            output: "all tests passed",
        });
        const delView = viewUserContent(delNotice);
        assert.equal(delView.empty, true);
        assert.equal(delView.content, "");

        const dmNotice = formatPeerDmSettlementNotice({
            sourceBotId: "master",
            sourceSessionId: asSessionId("s-0"),
            targetBotId: "research",
            targetHandle: "research",
            targetName: "Research Analyst",
            targetSessionId: asSessionId("peer-research-master"),
            status: "completed",
            replyText: "done",
            relayDepth: 1,
        });
        assert.match(dmNotice, /<bot_dispatch_result[^>]*kind="peer-dm"/);
        const dmView = viewUserContent(dmNotice);
        assert.equal(dmView.empty, true);
        assert.equal(dmView.content, "");
    });

    it("formats group delegation notices as plain text without XML tags", () => {
        const notice = formatDelegationGroupNotice("eng", {
            workId: "w-2",
            workspace: "/tmp/repo",
            sessionId: asSessionId("s-2"),
            status: "completed",
            background: true,
            output: "summary text",
        });
        assert.doesNotMatch(notice, /<bot_delegation_result>/);
        assert.match(notice, /\[Background task · @eng\]/);
        assert.match(notice, /summary text/);
    });

    it("projects structured <group_messages> into readable text without raw XML, background, or notices", () => {
        const oldMsg: BotGroupMessage = {
            msgId: "m-old",
            groupId: "g1",
            sender: { kind: "user", id: "user", name: "User", origin: "desktop" },
            content: "old unrelated topic",
            mentions: { all: false, botIds: [] },
            relayDepth: 0,
            createdAt: new Date("2026-12-30T05:00:00Z").getTime(),
        };
        const latestUser: BotGroupMessage = {
            msgId: "m-user",
            groupId: "g1",
            sender: { kind: "user", id: "user", name: "Owner", origin: "desktop" },
            content: "check <div> &amp;lt;span&amp;gt;",
            mentions: { all: false, botIds: ["master"] },
            relayDepth: 0,
            createdAt: new Date("2026-12-30T06:00:00Z").getTime(),
        };
        const peerMsg: BotGroupMessage = {
            msgId: "m-bot",
            groupId: "g1",
            sender: { kind: "bot", id: "master", name: "Master", handle: "master" },
            content: "Ready for review",
            mentions: { all: false, botIds: ["research"] },
            handoffs: [{ botId: "research", handle: "research", task: "verify numbers" }],
            relayDepth: 1,
            createdAt: new Date("2026-12-30T06:01:21Z").getTime(),
        };

        const raw = formatGroupDeltaPrompt([oldMsg, latestUser, peerMsg], {
            omittedCatchupCount: 4,
        });
        const view = viewUserContent(raw);
        assert.equal(view.empty, false);
        const text = String(view.content);
        assert.doesNotMatch(
            text,
            /<group_messages>|<current_wave>|<earlier_unread_background>|<notice>|<msg |<handoff /,
        );
        assert.doesNotMatch(text, /old unrelated topic/);
        assert.match(text, /Owner · \d{2}:\d{2}:\d{2}\ncheck <div> &amp;lt;span&amp;gt;/);
        assert.match(
            text,
            /Master \(@master\) · \d{2}:\d{2}:\d{2}\nReady for review\n↪ @research: verify numbers/,
        );
    });

    it("projects legacy <group_messages> and <group_live_update> cleanly", () => {
        const legacy = "<group_messages>\n[User]: 你们各自随便聊几句\n</group_messages>";
        assert.equal(viewUserContent(legacy).content, "[User]: 你们各自随便聊几句");

        const liveMsg: BotGroupMessage = {
            msgId: "m-live",
            groupId: "g1",
            sender: { kind: "bot", id: "master", name: "Master", handle: "master" },
            content: "Found an edge case",
            mentions: { all: false, botIds: [] },
            relayDepth: 1,
            createdAt: new Date("2026-12-30T06:02:00Z").getTime(),
        };
        const liveRaw = formatGroupLiveUpdate(liveMsg);
        const liveText = String(viewUserContent(liveRaw).content);
        assert.doesNotMatch(liveText, /<group_live_update>|<note>|<msg /);
        assert.match(liveText, /Master \(@master\) · \d{2}:\d{2}:\d{2}\nFound an edge case/);
    });

    it("strips legacy [Direct message from ...] headers from persisted peer sessions", () => {
        const botLegacy = "[Direct message from Master (@master)]\nCheck these 7 items";
        assert.equal(viewUserContent(botLegacy).content, "Check these 7 items");

        const extLegacy =
            "[Direct message from Workspace · taco]\n(Reply directly in your final response; it will be delivered back to the caller.)\nRun audit";
        assert.equal(viewUserContent(extLegacy).content, "Run audit");
    });

    it("leaves ordinary human text untouched including surrounding newlines", () => {
        const plain = "\nhello world\n";
        assert.equal(viewUserContent(plain).content, "\nhello world\n");
        const block = viewUserContent([{ type: "text", text: "\nkeep me\n" }] as Parameters<
            typeof viewUserContent
        >[0]);
        assert.deepEqual(block.content, [{ type: "text", text: "\nkeep me\n" }]);
    });

    it("preserves literal hidden tags inside projected <group_messages> bodies while stripping outer host tags", () => {
        const mixedMsg: BotGroupMessage = {
            msgId: "m-lit-1",
            groupId: "g1",
            sender: { kind: "user", id: "user", name: "Owner", origin: "desktop" },
            content:
                "Please wrap with <attachments>secret</attachments> and <bot_direct_message>x</bot_direct_message>",
            mentions: { all: false, botIds: [] },
            relayDepth: 0,
            createdAt: new Date("2026-12-30T06:03:00Z").getTime(),
        };
        const rawMixed = `${formatGroupDeltaPrompt([mixedMsg])}\n\n${tagWrap("message_meta", "ts: 2026-12-30T06:03:00Z")}`;
        const mixedView = viewUserContent(rawMixed);
        assert.equal(mixedView.empty, false);
        assert.match(
            String(mixedView.content),
            /Please wrap with <attachments>secret<\/attachments> and <bot_direct_message>x<\/bot_direct_message>/,
        );
        assert.doesNotMatch(String(mixedView.content), /<message_meta/);

        const soleTagMsg: BotGroupMessage = {
            ...mixedMsg,
            msgId: "m-lit-2",
            content: "<attachments>only-tag</attachments>",
        };
        const soleView = viewUserContent(formatGroupDeltaPrompt([soleTagMsg]));
        assert.equal(soleView.empty, false);
        assert.match(String(soleView.content), /<attachments>only-tag<\/attachments>/);
    });

    it("omits empty hidden user notices from runtime snapshot queues while keeping text and image messages", () => {
        const hiddenDel = formatDelegationSettlementNotice({
            workId: "w-q1",
            workspace: "/tmp/repo",
            sessionId: asSessionId("s-q1"),
            status: "completed",
            background: true,
            output: "ok",
        });
        const hiddenPeer = formatPeerDmSettlementNotice({
            sourceBotId: "master",
            sourceSessionId: asSessionId("s-0"),
            targetBotId: "research",
            targetHandle: "research",
            targetName: "Research",
            targetSessionId: asSessionId("peer-research-master"),
            status: "completed",
            replyText: "done",
            relayDepth: 1,
        });
        const runtime = toSessionRuntimeSnapshot(
            {
                transcript: [],
                operation: null,
                queues: [
                    {
                        entryId: "q-hidden-del",
                        kind: "followUp",
                        type: "message",
                        message: { role: "user", content: hiddenDel, timestamp: 1 },
                    },
                    {
                        entryId: "q-hidden-peer",
                        kind: "steer",
                        type: "message",
                        message: { role: "user", content: hiddenPeer, timestamp: 2 },
                    },
                    {
                        entryId: "q-text",
                        kind: "followUp",
                        type: "message",
                        message: { role: "user", content: "Keep me", timestamp: 3 },
                    },
                    {
                        entryId: "q-image",
                        kind: "followUp",
                        type: "message",
                        message: {
                            role: "user",
                            content: [{ type: "image", data: "abc", mimeType: "image/png" }],
                            timestamp: 4,
                        },
                    },
                ],
            } as unknown as Parameters<typeof toSessionRuntimeSnapshot>[0],
            {
                pendingCommandPermissions: [],
                inFlightAgentToolCallIds: [],
                settledBackgroundSubSessionIds: [],
            },
        );
        assert.deepEqual(
            runtime.queues.map((q) => q.entryId),
            ["q-text", "q-image"],
        );
    });
});
