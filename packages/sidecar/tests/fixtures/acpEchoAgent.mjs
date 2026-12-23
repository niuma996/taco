/**
 * acpEchoAgent — minimal ACP stdio agent echoing prompt in fixed reply so tests verify spawn→handshake→prompt→transcript path without model/network.
 * Run: node packages/sidecar/tests/fixtures/acpEchoAgent.mjs
 */
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

const app = agent({ name: "acp-echo" })
    .onRequest(methods.agent.initialize, ({ params }) => ({
        protocolVersion: params.protocolVersion,
        agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, embeddedContext: false },
            // The echo agent accepts a system prompt and offers a model
            // option, so the runtime's degradation paths are exercisable.
            sessionCapabilities: { systemPrompt: {} },
        },
        agentInfo: { name: "acp-echo", version: "1.0.0" },
    }))
    .onRequest(methods.agent.session.new, () => ({
        sessionId: `echo-${Date.now()}`,
        configOptions: [
            {
                type: "select",
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "echo-1",
                options: [{ value: "echo-1", name: "Echo 1" }],
            },
        ],
    }))
    .onRequest(methods.agent.session.load, ({ params }) => ({ sessionId: params.sessionId }))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        const text = params.prompt
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
        await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });
        return { stopReason: "end_turn" };
    });

const stream = ndJsonStream(
    /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(process.stdout)),
    /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(process.stdin)),
);
app.connect(stream);
