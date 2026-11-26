import assert from "node:assert/strict";
import { test } from "node:test";
import { asSessionId, asWorkspaceId, PushMethods, type ServerPush } from "@taco-ai/protocol";
import { ClientSinkRegistry } from "../../src/server/clientSinkRegistry.ts";
import { SessionEventLog } from "../../src/server/sessionEventLog.ts";
import { WorkspacePush } from "../../src/server/workspacePush.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";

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
    push.emit(PushMethods.Detached, workspace, session, {});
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
