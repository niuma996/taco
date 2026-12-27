/**
 * The queue watcher: a scheduled fire that had to queue its prompt learns
 * whether the entry ran via `queue_item_settled`.
 */

import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { createQueuedWatch } from "../../src/runtime/harness/queuedWatch.ts";
import type { AgentMessage } from "../../src/runtime/pi/types.ts";

const assistant = (text: string) =>
    ({ role: "assistant", content: [{ type: "text", text }] }) as unknown as AgentMessage;

function rig() {
    const attached = new EventEmitter();
    const lifecycle = new EventEmitter();
    const watch = createQueuedWatch(
        lifecycle as unknown as Parameters<typeof createQueuedWatch>[0],
        attached as unknown as Parameters<typeof createQueuedWatch>[1],
        "s-1",
    );
    return {
        watch,
        emit: (event: unknown) => attached.emit("event", event),
        detach: () => lifecycle.emit("session.detached", { sessionId: "s-1" }),
    };
}

const settled = (
    entryId: string,
    outcome: "placed" | "cancelled" | "aborted",
    operationId?: string,
) => ({
    type: "queue_item_settled",
    entryId,
    kind: "followUp",
    outcome,
    ...(operationId !== undefined ? { operationId } : {}),
});

describe("queued watch", () => {
    it("answers with the reply of the run that consumed the entry", async () => {
        const { watch, emit } = rig();
        const pending = watch.wait("e-1");
        emit({ type: "run_start", runId: "r-1" });
        emit(settled("e-1", "placed", "r-1"));
        emit({ type: "message_end", message: assistant("done") });
        emit({ type: "run_end", runId: "r-1", status: "completed" });
        assert.deepEqual(await pending, { kind: "answered", message: assistant("done") });
    });

    it("drops an entry cancelled or aborted before placement", async () => {
        for (const outcome of ["cancelled", "aborted"] as const) {
            const { watch, emit } = rig();
            const pending = watch.wait("e-1");
            emit(settled("e-1", outcome));
            assert.deepEqual(await pending, { kind: "dropped" });
        }
    });

    it("reports a run stopped after consuming the entry as aborted", async () => {
        const { watch, emit } = rig();
        const pending = watch.wait("e-1");
        emit(settled("e-1", "placed", "r-1"));
        emit({ type: "run_end", runId: "r-1", status: "aborted" });
        assert.deepEqual(await pending, { kind: "aborted" });
    });

    it("drops everything when the session goes away", async () => {
        const { watch, detach } = rig();
        const pending = watch.wait("e-1");
        detach();
        assert.deepEqual(await pending, { kind: "dropped" });
    });

    it("resolves immediately when placed before wait and answered later", async () => {
        const { watch, emit } = rig();
        emit(settled("e-1", "placed", "r-1"));
        const pending = watch.wait("e-1");
        emit({ type: "message_end", message: assistant("late") });
        emit({ type: "run_end", runId: "r-1", status: "completed" });
        assert.deepEqual(await pending, { kind: "answered", message: assistant("late") });
    });

    it("sees an entry settled before wait() was called", async () => {
        const { watch, emit } = rig();
        emit(settled("e-1", "cancelled"));
        assert.deepEqual(await watch.wait("e-1"), { kind: "dropped" });

        emit(settled("e-2", "aborted"));
        assert.deepEqual(await watch.wait("e-2"), { kind: "dropped" });

        emit(settled("e-3", "placed", "r-3"));
        emit({ type: "message_end", message: assistant("early") });
        emit({ type: "run_end", runId: "r-3", status: "completed" });
        assert.deepEqual(await watch.wait("e-3"), {
            kind: "answered",
            message: assistant("early"),
        });
    });

    it("does not cross-settle entries belonging to a different runId", async () => {
        const { watch, emit } = rig();
        const p1 = watch.wait("e-1");
        const p2 = watch.wait("e-2");
        emit(settled("e-1", "placed", "r-1"));
        emit(settled("e-2", "placed", "r-2"));
        emit({ type: "message_end", message: assistant("from-r1") });
        emit({ type: "run_end", runId: "r-1", status: "completed" });
        assert.deepEqual(await p1, { kind: "answered", message: assistant("from-r1") });
        emit({ type: "message_end", message: assistant("from-r2") });
        emit({ type: "run_end", runId: "r-2", status: "failed", error: { message: "boom" } });
        assert.deepEqual(await p2, { kind: "failed", message: "boom" });
    });

    it("stops listening and clears cached outcomes after stop()", async () => {
        const { watch, emit } = rig();
        emit(settled("e-cached", "cancelled"));
        const pending = watch.wait("e-1");
        watch.stop();
        emit(settled("e-1", "placed", "r-1"));
        assert.deepEqual(await pending, { kind: "dropped" });
        assert.deepEqual(await watch.wait("e-cached"), { kind: "dropped" });
    });
});

it("keeps queue_item_settled off the desktop wire in WorkspacePush", async () => {
    const { WorkspacePush } = await import("../../src/server/workspacePush.ts");
    const sent: unknown[] = [];
    const push = new WorkspacePush({
        getTransport: () =>
            ({
                send: async (frame: unknown) => {
                    sent.push(frame);
                },
            }) as never,
        clientSinks: { fanout: () => {} } as never,
        events: {
            next: () => 1,
            record: (frame: unknown) => frame,
            clearSession: () => {},
        } as never,
        getSessionKind: () => undefined,
        work: { on: () => {} } as never,
        pushChannel: () => {},
    });
    const ws = new EventEmitter();
    push.wire(
        Object.assign(ws, {
            permissionBroker: { on: () => {} },
            publishCurrentTaskSnapshot: () => {},
            publishCurrentPlanSnapshot: () => {},
        }) as never,
        "/tmp/ws" as never,
        {
            work: { on: () => {} } as never,
            uiLocale: () => undefined,
            onImSessionRenamed: () => {},
        },
    );
    ws.emit("session.event", {
        sessionId: "s-1",
        event: settled("e-1", "cancelled"),
    });
    assert.equal(sent.length, 0, "queue_item_settled must not be pushed to desktop clients");
});

it("keeps a terminating question as the queued run's outcome instead of an older assistant", async () => {
    const { watch, emit } = rig();
    const pending = watch.wait("e-q");
    emit(settled("e-q", "placed", "r-q"));
    emit({ type: "message_end", message: assistant("I need a decision") });
    const question = {
        role: "toolResult",
        toolName: "askUser",
        toolCallId: "q",
        details: { waiting: true },
    };
    emit({ type: "message_end", message: question });
    emit({ type: "run_end", runId: "r-q", status: "completed" });
    assert.deepEqual(await pending, { kind: "answered", message: question });
    watch.stop();
});
