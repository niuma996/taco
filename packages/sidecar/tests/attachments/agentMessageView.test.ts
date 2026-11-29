import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { asSessionId, asWorkspaceId, PushMethods, type SessionHistory } from "@taco-ai/protocol";
import { viewUserContent } from "../../src/attachments/userMessageView.ts";
import { toSessionRuntimeSnapshot } from "../../src/runtime/harness/sessionRuntimeSnapshot.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { registerBuiltinMethods } from "../../src/server/methods.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { tagWrap } from "../../src/tags/builder.ts";
import { buildImQuotesTag } from "../../src/tags/imQuotes.ts";
import { callMethod } from "../_helpers/handlerCall.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

registerBuiltinMethods();

describe("structured user message display", () => {
    const home = useTempTacoHome("agent-message-display");
    const quote = buildImQuotesTag([{ kind: "text", text: "historical note" }]);
    for (const relation of ["parent", "peer", "quote-only"] as const) {
        const provenance = { messageId: "delivery-1", senderSessionId: "sender", relation };
        const envelope =
            relation === "quote-only"
                ? quote
                : tagWrap("agent_message", "x".repeat(438), {
                      id: provenance.messageId,
                      from: provenance.senderSessionId,
                      relation,
                  });
        const message = { role: "user" as const, content: envelope, timestamp: 1000 };
        const expected = {
            ...message,
            ...(relation === "quote-only"
                ? {
                      content: "",
                      userSegments: [{ type: "quote", kind: "text", text: "historical note" }],
                  }
                : { content: "x".repeat(438), agentProvenance: provenance }),
        };
        it(`shows ${relation} content without changing the stored message`, () => {
            const { role: _role, timestamp: _timestamp, ...display } = expected;
            assert.deepEqual(viewUserContent(message.content), {
                ...display,
                attachments: [],
                empty: false,
            });
            assert.equal(message.content, envelope);
        });
        it(`keeps ${relation} display consistent in history, live pushes and snapshot queues`, async () => {
            const transport = new InMemoryTransport();
            const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
            const cwd = asWorkspaceId(mkdtempSync(join(home, "workspace-")));
            try {
                await server.start(transport, []);
                const ws = await server.ensureWorkspace(cwd);
                const history = await callMethod<SessionHistory>("session.history", {
                    server,
                    params: { workspace: cwd, sessionId: "child" },
                    workspace: {
                        getHistory: async () => ({
                            leafEntryId: "entry-1",
                            entries: [
                                {
                                    id: "entry-1",
                                    parentId: null,
                                    type: "message",
                                    timestamp: 1000,
                                    message,
                                },
                            ],
                        }),
                    },
                });
                ws.emit("session.event", {
                    sessionId: asSessionId("child"),
                    event: { type: "message_end", message },
                });
                const pushes = transport.sent.filter(
                    (frame) => "method" in frame && frame.method === PushMethods.Event,
                );
                assert.equal(pushes.length, 1);
                const push = pushes[0];
                assert.ok("params" in push);
                const { event } = push.params as { event: { message: unknown } };
                const runtime = toSessionRuntimeSnapshot(
                    {
                        transcript: [],
                        operation: null,
                        queues: [{ type: "message", entryId: "entry-1", kind: "steer", message }],
                    } as never,
                    {
                        pendingCommandPermissions: [],
                        inFlightAgentToolCallIds: [],
                        settledBackgroundSubSessionIds: [],
                    },
                );
                assert.deepEqual(history.entries[0]?.payload, expected);
                assert.deepEqual(event.message, expected);
                assert.deepEqual(runtime.queues[0]?.message, expected);
                assert.equal(message.content, envelope);
            } finally {
                await server.stop();
            }
        });
    }

    it("keeps other hidden tags hidden inside and around the envelope", () => {
        const content = [
            {
                type: "text" as const,
                text: '<env>private</env><agent_message from="sender" relation="peer">hello<subagent_result>private path</subagent_result></agent_message>',
            },
        ];
        assert.deepEqual(viewUserContent(content), {
            content: [{ type: "text", text: "hello" }],
            attachments: [],
            empty: false,
            agentProvenance: { senderSessionId: "sender", relation: "peer" },
        });
        assert.equal(
            viewUserContent("<subagent_result>private path</subagent_result>").empty,
            true,
        );
    });

    it("does not label human text, fenced examples or incomplete metadata as an agent delivery", () => {
        for (const text of [
            "hello",
            '```xml\n<agent_message from="sender" relation="peer">example</agent_message>\n```',
            'Example: <agent_message from="sender" relation="peer">example</agent_message>',
            '<agent_message from="sender" relation="other">example</agent_message>',
        ]) {
            assert.equal(Object.hasOwn(viewUserContent(text), "agentProvenance"), false);
        }
    });
});
