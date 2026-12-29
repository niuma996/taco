/**
 * node-tui — a minimal terminal UI that talks to taco-sidecar over NDJSON stdio.
 *
 * Demonstrates `createDefaultSidecarSpawn`, typed `TacoClient`, and reading
 * push frames (`session.event`) while an awaited RPC is in flight.
 *
 * Flow (protocol 3.0, JSON-RPC 2.0): start sidecar → handshake() (initialize RPC) →
 * create a session in `cwd` → each line typed at the prompt is sent via
 * `sessionPrompt` and its result printed.
 *
 * Model credentials are required for the LLM turns. Unless TACO_HOME is set
 * explicitly, the sidecar runs against a throwaway TACO_HOME so this demo never
 * touches real session history or connects configured IM channels.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { asWorkspaceId, type ServerPush } from "@taco-ai/protocol";
import { TacoClient } from "@taco-ai/shared/node";
import { createDefaultSidecarSpawn } from "@taco-ai/shared/spawn";
import { Terminal } from "./terminal.js";

const cwd = process.argv[2] ?? process.cwd();
const term = new Terminal();
const tempHome = process.env.TACO_HOME ? undefined : mkdtempSync(join(tmpdir(), "taco-node-tui-"));

const client = new TacoClient(
    createDefaultSidecarSpawn({
        command: process.env.TACO_SIDECAR_CMD ?? "taco-sidecar",
        args: process.env.TACO_SIDECAR_ARGS ? process.env.TACO_SIDECAR_ARGS.split(" ") : [],
        env: tempHome
            ? { TACO_HOME: tempHome, TACO_SESSIONS_ROOT: join(tempHome, "sessions") }
            : {},
    }),
);

// ── Push routing ───────────────────────────────────────────────────────────────
// RPC responses are delivered by awaiting the typed methods below — they never
// reach onPush. onPush only fires for server-initiated frames (no id-matched
// pending request): session.event, session.attached, tasks.updated, etc.
client.onPush((frame: ServerPush) => {
    const { method, params } = frame;
    if (method === "session.event") {
        term.print(`[event] ${JSON.stringify(params).slice(0, 120)}`);
    } else if (method === "session.error") {
        term.print(`[ERROR] ${(params as { error?: string }).error ?? "unknown"}`);
    } else {
        term.print(`[push] ${method}`);
    }
});

async function main() {
    try {
        await client.start();
        // handshake() sends initialize (JSON-RPC 2.0) and returns the typed
        // InitializeResult (serverVersion / pid / instanceId).
        const init = await client.handshake();
        term.print(
            `[init] version=${init.serverVersion} pid=${init.pid} ` +
                `instanceId=${init.instanceId} (TACO_HOME=${tempHome ?? process.env.TACO_HOME})`,
        );

        // Create a session in `cwd`. Without an initialPrompt the session is created
        // but not attached, so we pass one to attach + get the first reply in one call.
        const created = await client.sessionCreate({
            workspace: asWorkspaceId(cwd),
            initialPrompt: "hello",
        });
        const sessionId = created.sessionId;
        term.print(`[session] created + attached: ${sessionId}`);

        term.setPrompt("taco> ");
        const rl = createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: true,
        });
        // Route Ctrl-C through rl.close() so the loop exits and `finally` runs
        // client.dispose() and tempHome cleanup.
        rl.on("SIGINT", () => rl.close());

        for await (const line of rl) {
            const text = line.trim();
            if (!text) {
                term.setPrompt("taco> ");
                continue;
            }
            if (text === "/quit" || text === "/exit") break;

            term.print(`[sending] ${text}`);
            try {
                const result = await client.sessionPrompt({
                    workspace: asWorkspaceId(cwd),
                    sessionId,
                    text,
                });
                term.print(`[response] ${JSON.stringify(result).slice(0, 200)}`);
            } catch (err) {
                term.print(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
            }
            term.setPrompt("taco> ");
        }

        rl.close();
    } finally {
        await client.dispose();
        if (tempHome) rmSync(tempHome, { recursive: true, force: true });
    }
}

main().catch((err) => {
    process.stderr.write(`fatal: ${err?.stack ?? err}\n`);
    process.exit(1);
});
