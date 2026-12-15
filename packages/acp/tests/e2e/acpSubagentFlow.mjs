/**
 * End-to-end: ACP as the subagent side.
 *
 * A real daemon runs a real session whose model calls the `agent` tool; the
 * acp engine then spawns a real external ACP agent process (separate OS
 * process, own model call) and the answer reaches the parent session.
 *
 * The acp definition lives in the global scope only ($TACO_HOME/agents),
 * because an acp definition names a command to spawn.
 *
 *   TACO_E2E_MODEL_BASE_URL=http://127.0.0.1:15721 node packages/acp/tests/e2e/acpSubagentFlow.mjs
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    connectDaemon,
    createReporter,
    createSandbox,
    hasModelEndpoint,
    readSession,
    sessionFiles,
    startDaemon,
    stopDaemon,
} from "./harness.mjs";

if (!hasModelEndpoint()) {
    process.stderr.write("[acp-subagent] TACO_E2E_MODEL_BASE_URL is unset — skip\n");
    process.exit(0);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTERNAL_AGENT = join(HERE, "externalAgent.mjs");
const ANSWER = "SUBPONG";

const reporter = createReporter("acp-subagent");
const sandbox = createSandbox("acp-subagent");

writeFileSync(
    join(sandbox.home, "agents", "e2e-acp.md"),
    `---
name: e2e-acp
description: An external ACP agent used by the end-to-end check.
runtime: acp
acp:
  command: ${process.execPath}
  args:
    - ${EXTERNAL_AGENT}
  permissions: read-only
---
You are the external ACP agent. Answer with a short sentence.
`,
);

const daemon = await startDaemon(sandbox);

try {
    const { socket, send, pushes } = await connectDaemon(daemon.socketPath);

    const init = await send("initialize", {
        protocolVersion: { major: 3, minor: 0 },
        clientCapabilities: {},
    });
    reporter.check(
        "the daemon completes the handshake",
        init?.serverVersion !== undefined,
        JSON.stringify(init),
    );

    await send("workspace.ensure", { cwd: sandbox.workspace });
    reporter.check("workspace.ensure is accepted", true);

    const agents = await send("agents.list", { workspace: sandbox.workspace });
    const agentTypes = (agents?.agents ?? []).map((a) => a.agentType);
    reporter.check(
        "agents.list carries the acp agent",
        agentTypes.includes("e2e-acp"),
        agentTypes.join(","),
    );

    const created = await send("session.create", {
        workspace: sandbox.workspace,
        initialPrompt:
            "Use the agent tool exactly once with subagent_type e2e-acp and description " +
            "'acp e2e' and prompt 'Reply with exactly the word SUBPONG'. " +
            "Then reply with exactly the word DONE.",
    });
    const sessionId = created?.sessionId;
    reporter.check(
        "session.create returns a session",
        typeof sessionId === "string",
        JSON.stringify(created),
    );

    const deadline = Date.now() + 180_000;
    let assistantText = "";
    let sawAgentTool = false;
    let sawRunEnd = false;
    while (Date.now() < deadline) {
        assistantText = pushes
            .filter((p) => p.method === "session.event")
            .map((p) => p.params?.event)
            .filter((e) => e?.type === "message_end" && e?.message?.role === "assistant")
            .map((e) => (e.message.content ?? []).map((c) => c.text ?? "").join(""))
            .join("");
        sawAgentTool = pushes.some(
            (p) =>
                p.method === "session.tool_call_end" &&
                JSON.stringify(p.params ?? {}).includes("agent"),
        );
        sawRunEnd = pushes.some(
            (p) => p.method === "session.event" && p.params?.event?.type === "run_end",
        );
        if (sawRunEnd && assistantText.length > 0) break;
        await new Promise((r) => setTimeout(r, 300));
    }

    reporter.check("the parent session ran the agent tool", sawAgentTool);
    reporter.check("the parent session finished its turn", sawRunEnd);
    reporter.check("the parent replied DONE", /DONE/.test(assistantText), assistantText);
    reporter.check(
        "the subagent answer reached the parent turn",
        assistantText.includes(ANSWER),
        assistantText,
    );

    // The subagent's own session is on disk, next to the parent's.
    const files = sessionFiles(sandbox);
    const childFiles = files.filter((f) => !f.includes(sessionId));
    reporter.check("a child session file exists", childFiles.length > 0, files.join(","));
    for (const file of childFiles) {
        const body = readSession(file);
        reporter.check(
            `the child transcript records the exchange (${file.split("/").at(-1)})`,
            body.includes(ANSWER),
            body.slice(0, 600),
        );
    }

    socket.destroy();
} catch (err) {
    reporter.check("the flow runs without an exception", false, String(err?.stack ?? err));
} finally {
    daemon.child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 1200));
    daemon.child.kill("SIGKILL");
    await stopDaemon(sandbox);
    sandbox.cleanup();
}

process.exit(reporter.finish());
