import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CommandPermissionRequest } from "@taco-ai/protocol";
import type { UiMessage } from "../../../src/lib/chat/chatUtils";
import {
    createConversationWatermark,
    deriveAttentionState,
    observeConversationMessages,
    pickNextBlockedTarget,
    summarizeConversationActivity,
} from "../../../src/lib/chat/conversationActivity";
import { createEmptyWorkspace, type WorkspaceState } from "../../../src/lib/chat/workspaceReducer";

describe("bounded conversation read watermark", () => {
    it("retains at most 32 fingerprints while remembering the newest observed timestamp", () => {
        const watermark = createConversationWatermark();
        const messages: UiMessage[] = Array.from({ length: 5000 }, (_, i) => ({
            id: `user-${i}`,
            kind: "user",
            text: `message ${i}`,
            ts: i + 200,
        }));
        observeConversationMessages(watermark, messages, true, 100);
        assert.ok(watermark.fingerprints.size <= 32);
        assert.equal(watermark.latestTimestamp, 5199);
        const replay: UiMessage[] = [
            { id: "replayed-old", kind: "user", text: "message 0", ts: 200 },
        ];
        assert.equal(observeConversationMessages(watermark, replay, true, 100), false);
        assert.equal(watermark.latestTimestamp, 5199);
        assert.equal(
            observeConversationMessages(
                watermark,
                [...messages, { id: "next", kind: "user", text: "new remote message", ts: 6000 }],
                true,
                100,
            ),
            true,
        );
        assert.ok(watermark.fingerprints.size <= 32);
    });
});

describe("replayed message identity", () => {
    it("does not turn timestamp collisions into unread on an identical replay", () => {
        const watermark = createConversationWatermark();
        const messages: UiMessage[] = [
            { id: "first-live", kind: "user", text: "first", ts: 200 },
            { id: "second-live", kind: "user", text: "second", ts: 200 },
        ];
        observeConversationMessages(watermark, messages, false, 100);
        const replay = messages.map((message, i) => ({ ...message, id: `persisted-${i}` }));
        assert.equal(observeConversationMessages(watermark, replay, true, 100), false);
    });
});

describe("attention state and next-blocked selection", () => {
    it("prioritizes blocked > working > done > idle", () => {
        assert.equal(
            deriveAttentionState({ waiting: true, error: false, running: true }, true),
            "blocked",
        );
        assert.equal(
            deriveAttentionState({ waiting: false, error: true, running: true }, true),
            "blocked",
        );
        assert.equal(
            deriveAttentionState({ waiting: false, error: false, running: true }, true),
            "working",
        );
        assert.equal(
            deriveAttentionState({ waiting: false, error: false, running: false }, true),
            "done",
        );
        assert.equal(
            deriveAttentionState({ waiting: false, error: false, running: false }, false),
            "idle",
        );

        const summary = summarizeConversationActivity([
            { running: true, waiting: false, incomplete: false, error: false, unread: false },
            { running: false, waiting: true, incomplete: false, error: false, unread: false },
        ]);
        assert.equal(summary.attention, "blocked");
    });

    it("returns null when no session is blocked and cycles deterministically across blocked sessions", () => {
        const wsA = createEmptyWorkspace("/ws-a");
        const wsB = createEmptyWorkspace("/ws-b");
        wsA.sessionStatesById = {
            s1: {
                ...wsA.sessionStatesById.s1,
                messages: [],
                historyLoaded: true,
                execution: "running",
                pending: false,
                sync: "current",
                askUserPending: {},
                agentToolPending: {},
                backgroundSubagents: {},
                queued: [],
            } as WorkspaceState["sessionStatesById"][string],
        };
        assert.equal(pickNextBlockedTarget({ "/ws-a": wsA, "/ws-b": wsB }, null), null);

        wsA.sessionStatesById.s1 = {
            ...wsA.sessionStatesById.s1,
            askUserPending: { "tc-1": true },
        } as WorkspaceState["sessionStatesById"][string];
        wsB.pendingCommandPermissions = {
            "req-1": {
                requestId: "req-1",
                sessionId: "child",
                displaySessionId: "parent",
                command: "rm -rf foo",
            } as CommandPermissionRequest,
        };
        const workspaces = { "/ws-b": wsB, "/ws-a": wsA };

        const first = pickNextBlockedTarget(workspaces, null);
        assert.deepEqual(first, { workspace: "/ws-a", sessionId: "s1" });
        const second = pickNextBlockedTarget(workspaces, first);
        assert.deepEqual(second, { workspace: "/ws-b", sessionId: "parent" });
        const wrapped = pickNextBlockedTarget(workspaces, second);
        assert.deepEqual(wrapped, { workspace: "/ws-a", sessionId: "s1" });

        // Hidden worktrees are excluded, and a sole waiting target equal to current returns null.
        const onlyVisible = pickNextBlockedTarget(workspaces, null, {
            hiddenWorkspaces: new Set(["/ws-b"]),
        });
        assert.deepEqual(onlyVisible, { workspace: "/ws-a", sessionId: "s1" });
        assert.equal(
            pickNextBlockedTarget(workspaces, onlyVisible, {
                hiddenWorkspaces: new Set(["/ws-b"]),
            }),
            null,
        );

        // Sticky historical [session.error] without waiting is excluded from jump rotation.
        const wsErr = createEmptyWorkspace("/ws-err");
        wsErr.sessionStatesById = {
            e1: {
                ...wsA.sessionStatesById.s1,
                askUserPending: {},
                messages: [{ id: "sys-1", kind: "system", text: "[session.error] boom", ts: 100 }],
            } as WorkspaceState["sessionStatesById"][string],
        };
        assert.equal(pickNextBlockedTarget({ "/ws-err": wsErr }, null), null);
    });
});
