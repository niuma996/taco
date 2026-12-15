/**
 * End-to-end: ACP as the server side.
 *
 * A real `taco acp` bridge process (spawned from this checkout) serves a
 * real ACP client over stdio, in front of a real daemon and a real model.
 *
 * Covers: the initialize handshake, session/new, a prompt whose streaming
 * session/update frames reach the editor, history replay through
 * session/load, the model's config options, session/close, an approval
 * request answered by the editor, and a cancelled turn.
 *
 *   TACO_E2E_MODEL_BASE_URL=http://127.0.0.1:15721 node packages/acp/tests/e2e/acpServerFlow.mjs
 */
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
    client as createClientApp,
    methods,
    ndJsonStream,
    PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";
import {
    CLI_ENTRY,
    createReporter,
    createSandbox,
    hasModelEndpoint,
    REPO_ROOT,
    sandboxEnv,
    stopDaemon,
} from "./harness.mjs";

if (!hasModelEndpoint()) {
    process.stderr.write("[acp-server] TACO_E2E_MODEL_BASE_URL is unset — skip\n");
    process.exit(0);
}

const reporter = createReporter("acp-server");
const sandbox = createSandbox("acp-server");
const bridge = spawn(process.execPath, [CLI_ENTRY, "acp"], {
    cwd: REPO_ROOT,
    env: sandboxEnv(sandbox),
    stdio: ["pipe", "pipe", "pipe"],
});
let bridgeStderr = "";
bridge.stderr.on("data", (chunk) => {
    bridgeStderr += chunk.toString();
});

const updates = [];
const permissionRequests = [];
const permissionAnswer = "allow_once";

const app = createClientApp({ name: "e2e-editor" });
app.onRequest(methods.client.session.requestPermission, async ({ params }) => {
    permissionRequests.push(params);
    return { outcome: { outcome: "selected", optionId: permissionAnswer } };
});
app.onRequest(methods.client.fs.readTextFile, () => ({ content: "" }));
app.onRequest(methods.client.fs.writeTextFile, () => ({}));
app.onRequest(methods.client.elicitation.create, () => ({ action: "cancel" }));
app.onNotification(methods.client.session.update, ({ params }) => {
    updates.push(params);
});

const connection = app.connect(
    ndJsonStream(Writable.toWeb(bridge.stdin), Readable.toWeb(bridge.stdout)),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The assistant text streamed so far, per session. */
function streamedText(sessionId) {
    return updates
        .filter((u) => u.sessionId === sessionId)
        .map((u) => u.update)
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => u.content?.text ?? "")
        .join("");
}

try {
    const init = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "e2e-editor", version: "0.0.0" },
    });
    reporter.check(
        "initialize returns protocol version 1",
        init.protocolVersion === 1,
        String(init.protocolVersion),
    );
    reporter.check(
        "the agent advertises loadSession",
        init.agentCapabilities?.loadSession === true,
    );

    const created = await connection.agent.request(methods.agent.session.new, {
        cwd: sandbox.workspace,
        mcpServers: [],
    });
    reporter.check(
        "session/new returns a session id",
        typeof created.sessionId === "string" && created.sessionId.length > 0,
    );
    reporter.check(
        "configOptions carry a model choice",
        (created.configOptions ?? []).some((o) => o.category === "model"),
        JSON.stringify(created.configOptions ?? []),
    );

    const prompt = await connection.agent.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Reply with exactly the word PONG and nothing else." }],
    });
    reporter.check(
        "the prompt ends the turn",
        prompt.stopReason === "end_turn",
        JSON.stringify(prompt.stopReason),
    );
    const text = streamedText(created.sessionId);
    reporter.check("the editor received streamed text", text.length > 0);
    reporter.check("the streamed text carries the answer", /PONG/i.test(text), text);

    const before = updates.length;
    const loaded = await connection.agent.request(methods.agent.session.load, {
        sessionId: created.sessionId,
        cwd: sandbox.workspace,
        mcpServers: [],
    });
    reporter.check("session/load succeeds", loaded !== undefined);
    const replayed = updates
        .slice(before)
        .map((u) => u.update)
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => u.content?.text ?? "")
        .join("");
    reporter.check("session/load replays the history", replayed.length > 0);

    await connection.agent.request(methods.agent.session.close, { sessionId: created.sessionId });
    reporter.check("session/close succeeds", true);

    // An approval request reaches the editor as session/request_permission.
    const approver = await connection.agent.request(methods.agent.session.new, {
        cwd: sandbox.workspace,
        mcpServers: [],
    });
    const approvalPrompt = connection.agent.request(methods.agent.session.prompt, {
        sessionId: approver.sessionId,
        prompt: [
            {
                type: "text",
                text: "Run the bash tool with command `echo hi`. Approvals are required in this session; then reply with exactly DONE.",
            },
        ],
    });
    const deadline = Date.now() + 120_000;
    while (permissionRequests.length === 0 && Date.now() < deadline) await sleep(200);
    reporter.check("an approval request reached the editor", permissionRequests.length > 0);
    if (permissionRequests.length > 0) {
        const options = permissionRequests[0].options.map((o) => o.kind);
        reporter.check(
            "the request offers allow_once",
            options.includes("allow_once"),
            options.join(","),
        );
        reporter.check(
            "the request offers reject_once",
            options.includes("reject_once"),
            options.join(","),
        );
    }
    const approvalResult = await approvalPrompt;
    reporter.check(
        "the turn finishes after the approval",
        approvalResult.stopReason === "end_turn",
        JSON.stringify(approvalResult),
    );

    // A cancelled turn reports "cancelled".
    const cancelled = await connection.agent.request(methods.agent.session.new, {
        cwd: sandbox.workspace,
        mcpServers: [],
    });
    const cancelPrompt = connection.agent.request(methods.agent.session.prompt, {
        sessionId: cancelled.sessionId,
        prompt: [{ type: "text", text: "Count from 1 to 10000 slowly, one number per line." }],
    });
    await sleep(2500);
    await connection.agent.notify(methods.agent.session.cancel, { sessionId: cancelled.sessionId });
    const cancelResult = await Promise.race([
        cancelPrompt,
        sleep(60_000).then(() => ({ stopReason: "timeout" })),
    ]);
    reporter.check(
        "a cancelled prompt returns cancelled",
        cancelResult.stopReason === "cancelled",
        JSON.stringify(cancelResult),
    );
} catch (err) {
    reporter.check("the flow runs without an exception", false, String(err?.stack ?? err));
    process.stderr.write(
        `[acp-server] bridge stderr:\n${bridgeStderr.split("\n").slice(-20).join("\n")}\n`,
    );
} finally {
    try {
        connection.close();
    } catch {
        // already closed
    }
    bridge.kill("SIGTERM");
    await sleep(600);
    bridge.kill("SIGKILL");
    await stopDaemon(sandbox);
    sandbox.cleanup();
}

process.exit(reporter.finish());
