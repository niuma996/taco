import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { asSessionId, asWorkspaceId } from "@taco-ai/protocol";
import { PermissionBroker } from "../../src/permissions/permissionBroker.ts";
import { ClientSinkRegistry } from "../../src/server/clientSinkRegistry.ts";
import { SessionEventLog } from "../../src/server/sessionEventLog.ts";
import { WorkspacePush } from "../../src/server/workspacePush.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";

test("workspace lifecycle forwarding keeps started distinct from spawned and preserves settled runId", () => {
    const transport = new InMemoryTransport();
    const push = new WorkspacePush({
        events: new SessionEventLog(),
        clientSinks: new ClientSinkRegistry(),
        getTransport: () => transport,
        getSessionKind: () => "main",
        work: { ownsInboundReply: () => false, controller: { isHoldingReplies: () => false } },
        pushChannel: () => assert.fail("local event must not be sent to IM"),
    });
    const ws = Object.assign(new EventEmitter(), {
        permissionBroker: new PermissionBroker(() => ({ mode: "ask" })),
        publishCurrentTaskSnapshot: () => {},
        publishCurrentPlanSnapshot: () => {},
    });
    push.wire(ws, asWorkspaceId("/w"), {
        work: { permissionRequested: () => {}, permissionResolved: () => {} },
        uiLocale: () => undefined,
        onImSessionRenamed: () => {},
    });
    const payload = {
        parentSessionId: asSessionId("parent"),
        parentToolCallId: "original-spawn",
        subSessionId: asSessionId("child"),
        agentType: "reviewer",
        runId: "run-1",
        startedAt: 1_000,
    };
    const settledPayload = { ...payload, outcome: "completed", settledAt: 2_000 };
    ws.emit("subagent.started", payload);
    ws.emit("subagent.settled", settledPayload);
    const pushes = transport.sent.flatMap((frame) => {
        if (!("method" in frame)) return [];
        const { method, workspace, session, params } = frame;
        return [{ method, workspace, session, params }];
    });
    assert.deepEqual(pushes, [
        { method: "subagent.started", workspace: "/w", session: "parent", params: payload },
        {
            method: "subagent.settled",
            workspace: "/w",
            session: "parent",
            params: settledPayload,
        },
    ]);
});
