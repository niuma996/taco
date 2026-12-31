/**
 * Pure tests for retryable trailing-turn detection and guarded retry flow.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AttachmentStageResult } from "@taco-ai/protocol";
import type { UiMessage } from "../../../src/lib/chat/chatUtils";
import { findRetryableTurn, runRetryMessageFlow } from "../../../src/lib/chat/retryableTurn";

const userMsg = (id: string, text = "hello", extra: Partial<UiMessage> = {}): UiMessage =>
    ({ id, kind: "user", text, ts: 1, ...extra }) as UiMessage;

const asstMsg = (
    id: string,
    overrides: Partial<Extract<UiMessage, { kind: "assistant" }>> = {},
): UiMessage => ({
    id,
    kind: "assistant",
    text: "reply",
    ts: 2,
    tools: [],
    thinking: [],
    ...overrides,
});

const asstErrMsg = (id = "asst-err-3", text = "⚠ network error"): UiMessage => ({
    id,
    kind: "system",
    text,
    ts: 3,
    failureKind: "modelConnection",
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

describe("findRetryableTurn", () => {
    it("returns null for a normally completed turn", () => {
        assert.equal(findRetryableTurn([userMsg("u1"), asstMsg("a1")]), null);
    });

    it("returns null for a trailing user row with no failure signal (including empty aborts)", () => {
        assert.equal(findRetryableTurn([userMsg("u1", "stopped immediately")]), null);
    });

    it("targets an errored or aborted assistant message as the retry anchor", () => {
        for (const stopReason of ["error", "aborted"] as const) {
            const u = userMsg("u1", "do something");
            const a = asstMsg("a1", { stopReason });
            const target = findRetryableTurn([u, a]);
            assert.deepEqual(target, { anchorMessageId: "a1", userMessage: u });
        }
    });

    it("targets a trailing assistant-error system row", () => {
        const u = userMsg("u1", "retry me");
        const s = asstErrMsg("asst-err-2");
        assert.deepEqual(findRetryableTurn([u, s]), {
            anchorMessageId: "asst-err-2",
            userMessage: u,
        });
    });

    it("retries multi-step turns that ran a tool call before failing", () => {
        const u = userMsg("u1", "check file");
        const toolStep = asstMsg("a1", {
            text: "",
            stopReason: "toolUse",
            tools: [{ id: "t1", name: "read", status: "ok", args: { path: "a.ts" } }],
        });
        const s = asstErrMsg("asst-err-3");
        assert.deepEqual(findRetryableTurn([u, toolStep, s]), {
            anchorMessageId: "asst-err-3",
            userMessage: u,
        });
    });

    it("retries multi-step turns that ran a tool call before aborting", () => {
        const u = userMsg("u1", "check file");
        const toolStep = asstMsg("a1", {
            text: "",
            stopReason: "toolUse",
            tools: [{ id: "t1", name: "read", status: "ok", args: { path: "a.ts" } }],
        });
        const aborted = asstMsg("a2", { text: "partial", stopReason: "aborted" });
        assert.deepEqual(findRetryableTurn([u, toolStep, aborted]), {
            anchorMessageId: "a2",
            userMessage: u,
        });
    });

    it("ignores unrelated generic sidecar system error rows", () => {
        const u = userMsg("u1", "hello");
        const sidecarErr: UiMessage = {
            id: "sys-12345-abcd",
            kind: "system",
            text: "[session.error] transient background error",
            ts: 3,
        };
        assert.equal(findRetryableTurn([u, sidecarErr]), null);
    });

    it("falls back to the user message when the failed assistant bubble is empty", () => {
        const u = userMsg("u1", "prompt");
        const emptyErr = asstMsg("a1", { text: "", stopReason: "error" });
        assert.deepEqual(findRetryableTurn([u, emptyErr]), {
            anchorMessageId: "u1",
            userMessage: u,
        });
    });

    it("ignores agent-provenance messages when searching for a human prompt", () => {
        const agent = userMsg("u-agent", "handoff", {
            agentProvenance: { relation: "parent", senderSessionId: "p1" },
        } as Partial<UiMessage>);
        assert.equal(findRetryableTurn([agent, asstErrMsg("asst-err-1")]), null);
    });

    it("returns null if a completed assistant reply landed after an earlier failure", () => {
        const u = userMsg("u1", "prompt");
        const err = asstMsg("a1", { stopReason: "error" });
        const ok = asstMsg("a2", { text: "recovered", stopReason: "stop" });
        assert.equal(findRetryableTurn([u, err, ok]), null);
    });

    it("skips trailing tool rows and non-failure system rows when selecting anchorMessageId", () => {
        const u = userMsg("u1", "prompt");
        const s = asstErrMsg("asst-err-1");
        const tool: UiMessage = { id: "t1", kind: "tool", text: "tool output", ts: 4 };
        const sidecarErr: UiMessage = { id: "sys-2", kind: "system", text: "notice", ts: 5 };
        assert.deepEqual(findRetryableTurn([u, s, tool, sidecarErr]), {
            anchorMessageId: "asst-err-1",
            userMessage: u,
        });
    });
});

describe("runRetryMessageFlow", () => {
    const target = { kind: "session", workspace: "/ws", sessionId: "s1" } as const;
    const stagedResult: AttachmentStageResult = {
        id: "att-1",
        name: "note.txt",
        mimeType: "text/plain",
        size: 12,
        kind: "file",
    };

    it("stages attachments and submits with images set to undefined", async () => {
        const calls: unknown[][] = [];
        const u = userMsg("u1", "retry with file", {
            attachments: [
                {
                    name: "note.txt",
                    path: "/ws/note.txt",
                    mimeType: "text/plain",
                    size: 12,
                    kind: "file",
                },
            ],
            images: [{ type: "image", mimeType: "image/png", data: "YWJj" }],
        }) as Extract<UiMessage, { kind: "user" }>;
        let stageCalls = 0;

        const res = await runRetryMessageFlow({
            target,
            userMessage: u,
            captureNavigationGuard: () => () => true,
            canSubmitNow: () => true,
            stageAttachment: async () => {
                stageCalls += 1;
                return { ...stagedResult, id: `att-${stageCalls}` };
            },
            submitPrompt: async (...args) => {
                calls.push(args);
            },
        });

        assert.deepEqual(res, { submitted: true, skippedAttachment: false });
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.[2], undefined);
        assert.equal((calls[0]?.[3] as unknown[]).length, 2);
        assert.equal(calls[0]?.[4], false);
    });

    it("aborts without submitting or notifying if navigation guard expires during staging", async () => {
        const stage = deferred<AttachmentStageResult>();
        let isCurrent = true;
        let submitted = false;
        const u = userMsg("u1", "retry", {
            attachments: [
                {
                    name: "note.txt",
                    path: "/ws/note.txt",
                    mimeType: "text/plain",
                    size: 12,
                    kind: "file",
                },
            ],
        }) as Extract<UiMessage, { kind: "user" }>;

        const pending = runRetryMessageFlow({
            target,
            userMessage: u,
            captureNavigationGuard: () => () => isCurrent,
            canSubmitNow: () => true,
            stageAttachment: () => stage.promise,
            submitPrompt: async () => {
                submitted = true;
            },
        });

        isCurrent = false;
        stage.resolve(stagedResult);
        const res = await pending;

        assert.deepEqual(res, {
            submitted: false,
            skippedAttachment: false,
            abortedReason: "navigated",
        });
        assert.equal(submitted, false);
    });

    it("aborts without submitting if the session becomes busy or compacting during staging", async () => {
        const stage = deferred<AttachmentStageResult>();
        let canSubmit = true;
        let submitted = false;
        const u = userMsg("u1", "retry", {
            attachments: [
                {
                    name: "note.txt",
                    path: "/ws/note.txt",
                    mimeType: "text/plain",
                    size: 12,
                    kind: "file",
                },
            ],
        }) as Extract<UiMessage, { kind: "user" }>;

        const pending = runRetryMessageFlow({
            target,
            userMessage: u,
            captureNavigationGuard: () => () => true,
            canSubmitNow: () => canSubmit,
            stageAttachment: () => stage.promise,
            submitPrompt: async () => {
                submitted = true;
            },
        });

        canSubmit = false;
        stage.resolve(stagedResult);
        const res = await pending;

        assert.deepEqual(res, {
            submitted: false,
            skippedAttachment: false,
            abortedReason: "busy",
        });
        assert.equal(submitted, false);
    });
});
