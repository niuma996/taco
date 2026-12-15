/**
 * @taco-ai/acp — serve an editor (Zed, JetBrains, Neovim, ...) over ACP.
 *
 * stdout is the ACP JSON-RPC channel and nothing else: diagnostics go to
 * stderr. The daemon connection is opened here, before the stream is wired, so
 * a protocol mismatch fails with a plain stderr error instead of an editor
 * that connects and then sees every request rejected.
 */

import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { TacoAcpBridge } from "./bridge.js";
import { DaemonClient } from "./daemonClient.js";

export interface AcpRunOptions {
    /** NDJSON socket path of the running Taco daemon. */
    socketPath: string;
    /** Diagnostics sink; defaults to stderr. */
    log?: (line: string) => void;
}

export async function runAcpAgent(opts: AcpRunOptions): Promise<void> {
    if (process.env.TACO_ACP_SUBAGENT === "1") {
        throw new Error(
            "refusing to start `taco acp` inside a Taco ACP subagent (recursive loopback into the parent daemon is disallowed)",
        );
    }
    const log = opts.log ?? ((line: string) => process.stderr.write(`[taco acp] ${line}\n`));
    const daemon = new DaemonClient(opts.socketPath);
    await daemon.connect();
    await daemon.handshake();

    const bridge = new TacoAcpBridge(daemon, log);
    const app = agent({ name: "taco" })
        .onConnect((connection) => bridge.setClient(connection.client))
        .onRequest(methods.agent.initialize, ({ params }) => bridge.initialize(params))
        .onRequest(methods.agent.session.new, ({ params }) => bridge.newSession(params))
        .onRequest(methods.agent.session.load, ({ params }) => bridge.loadSession(params))
        .onRequest(methods.agent.session.prompt, ({ params }) => bridge.prompt(params))
        .onRequest(methods.agent.session.close, ({ params }) => bridge.closeSession(params))
        .onRequest(methods.agent.session.setConfigOption, ({ params }) =>
            bridge.setConfigOption(params),
        )
        .onNotification(methods.agent.session.cancel, ({ params }) => bridge.cancel(params));

    bridge.start();
    const stream = ndJsonStream(
        Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    );
    const connection = app.connect(stream);
    // The daemon owns every session this bridge serves. When it restarts (a
    // crash or an upgrade) the socket drops and this bridge can no longer
    // serve the editor, so end the ACP connection and let the editor launch
    // a fresh bridge instead of leaving a half-dead process behind.
    let daemonDropError: Error | undefined;
    daemon.onClose((reason) => {
        daemonDropError = reason;
        log(`daemon connection closed: ${reason.message}`);
        connection.close(reason);
    });
    // A signal should run the same shutdown as a clean editor close, releasing
    // this bridge's sessions rather than leaving them for the reaper.
    const onSignal = () => connection.close();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
        await connection.closed;
    } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        await bridge.stop();
    }
    if (daemonDropError !== undefined) throw daemonDropError;
}
