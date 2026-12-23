import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import type { ServerPush, SessionAttachResult } from "@taco-ai/protocol";
import { asSessionId, asWorkspaceId, PushMethods } from "@taco-ai/protocol";
import { PermissionBroker } from "../../src/permissions/permissionBroker.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { ClientSinkRegistry } from "../../src/server/clientSinkRegistry.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { SessionEventLog } from "../../src/server/sessionEventLog.ts";
import { WorkspacePush } from "../../src/server/workspacePush.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";

describe("workspacePush", () => {
    test("sequenced deletion reaches each client once and expires after the replay window", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const workspace = asWorkspaceId("/workspace");
        const session = asSessionId("session");
        const events = new SessionEventLog();
        const transport = new InMemoryTransport();
        const otherClient = new InMemoryTransport();
        const clientSinks = new ClientSinkRegistry();
        clientSinks.add(transport);
        clientSinks.add(otherClient);
        const push = new WorkspacePush({
            events,
            clientSinks,
            getTransport: () => transport,
            getSessionKind: () => "main",
            work: { ownsInboundReply: () => false, controller: { isHoldingReplies: () => false } },
            pushChannel: () => assert.fail("local deletion must not be sent to IM"),
        });
        push.emit(PushMethods.Attached, workspace, session, {});
        push.sessionDeleted(workspace, session);
        const replay = events.replay(workspace, session, 1).events;
        assert.deepEqual(transport.sent, otherClient.sent);
        assert.deepEqual(transport.sent.slice(1), replay);
        assert.deepEqual(
            replay.map(({ method, seq }: ServerPush) => [method, seq]),
            [[PushMethods.SessionDeleted, 2]],
        );
        t.mock.timers.tick(60_000);
        assert.equal(events.replay(workspace, session, 1).resetRequired, true);
    });
});

describe("subagentPush", () => {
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
});

describe("subagentAttach", () => {
    test("attach returns optional active chat runs for recovery and tolerates older workspace implementations", async () => {
        const run = {
            parentSessionId: asSessionId("parent"),
            parentToolCallId: "original-spawn",
            subSessionId: asSessionId("child"),
            agentType: "reviewer",
            runId: "run-1",
        };
        for (const activeSubagentChatRuns of [undefined, () => [run]]) {
            const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
            server.hydrateSessionEvents = async () => undefined;
            server.ensureWorkspace = async () =>
                ({
                    attach: async () => ({ getExecutionState: async () => "idle" }),
                    inFlightAgentToolCallIds: () => [],
                    settledBackgroundSubSessionIds: async () => ["child"],
                    ...(activeSubagentChatRuns
                        ? {
                              activeSubagentChatRuns: (sid: string) => {
                                  assert.equal(sid, "parent");
                                  return activeSubagentChatRuns();
                              },
                          }
                        : {}),
                }) as never;
            const response = await server.dispatchRpc({
                id: "attach",
                method: "session.attach",
                params: { workspace: "/w", sessionId: "parent" },
            });
            assert.equal(response.ok, true);
            if (!response.ok) return;
            const result = response.result as SessionAttachResult;
            assert.deepEqual(result.activeSubagentChatRuns, activeSubagentChatRuns?.());
            assert.equal("activeSubagentChatRuns" in result, !!activeSubagentChatRuns);
        }
    });
});
