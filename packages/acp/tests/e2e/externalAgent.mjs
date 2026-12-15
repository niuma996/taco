/**
 * A real external ACP agent for the end-to-end flows.
 *
 * It speaks the Agent Client Protocol over stdio like any editor-facing ACP
 * agent, and answers prompts by calling the configured model endpoint — so
 * the subagent is an independent process with its own model loop, not a
 * canned-response stub.
 */
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

const BASE_URL = process.env.TACO_E2E_MODEL_BASE_URL;
const MODEL = process.env.TACO_E2E_MODEL_ID ?? "claude-sonnet-4-5";
const KEY = process.env.TACO_E2E_MODEL_API_KEY ?? "e2e-local-endpoint";

/** What the agent answers with, so a flow can assert on it. */
const ANSWER = process.env.TACO_E2E_AGENT_ANSWER ?? "SUBPONG";

async function askModel(prompt) {
    const res = await fetch(`${BASE_URL}/v1/messages`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-api-key": KEY,
            "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
            model: MODEL,
            max_tokens: 512,
            messages: [{ role: "user", content: prompt }],
        }),
    });
    if (!res.ok) throw new Error(`model HTTP ${res.status}: ${await res.text()}`);
    const body = await res.json();
    const text = (body.content ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
    return text.trim() === "" ? ANSWER : text;
}

const app = agent({ name: "e2e-acp-agent" })
    .onRequest(methods.agent.initialize, ({ params }) => ({
        protocolVersion: params.protocolVersion,
        agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, embeddedContext: false },
        },
        agentInfo: { name: "e2e-acp-agent", version: "1.0.0" },
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: `e2e-${Date.now()}` }))
    .onRequest(methods.agent.session.load, ({ params }) => ({ sessionId: params.sessionId }))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        const prompt = params.prompt
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
        const answer = await askModel(prompt);
        await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: answer },
            },
        });
        return { stopReason: "end_turn" };
    });

app.connect(
    ndJsonStream(
        /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(process.stdout)),
        /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(process.stdin)),
    ),
);
