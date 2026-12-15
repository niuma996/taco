/**
 * controlNode — round-trip tests against a real echo server. Unix domain
 * sockets are used because TCP loopback listening may be blocked in a
 * restricted sandbox; the helper accepts any path-or-host `net.connect`
 * takes, so this is a test-time convenience only.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { controlRequest } from "../controlNode.ts";
import { FrameDispatcher } from "../dispatcher.js";

let tmpDir: string;

before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "taco-controlnode-"));
});

after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Per-test server factory. `mode` controls how the server replies:
 *   - "ok": echo back the request id with a configured result
 *   - "err": reply with { error: { code, message } }
 *   - "malformed": write invalid JSON
 *   - "drop": close the socket immediately after accepting the connection
 *   - "silent": accept but never reply (timeout test)
 */
async function startServer(
    mode: "ok" | "err" | "malformed" | "drop" | "silent",
    result: unknown = { ok: true },
    errorBody: { code: string; message: string } = {
        code: "shutdown_in_progress",
        message: "test error",
    },
): Promise<{ endpoint: string; close: () => Promise<void> }> {
    const socketPath = join(
        tmpDir,
        `${mode}-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
    );
    const openSockets = new Set<Socket>();
    const server: Server = createServer((sock: Socket) => {
        openSockets.add(sock);
        sock.on("close", () => openSockets.delete(sock));
        if (mode === "silent") {
            return;
        }
        let buf = "";
        sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl < 0) return;
            const line = buf.slice(0, nl);
            let req: { id?: unknown; params?: unknown } = {};
            try {
                req = JSON.parse(line);
            } catch {
                sock.destroy();
                return;
            }
            const id = typeof req.id === "number" ? req.id : 0;
            if (mode === "drop") {
                // Graceful half-close: end() the server side. Client sees
                // the remote end-of-stream and fires 'close' without any
                // reply data — the helper's close-before-reply branch is
                // the contract.
                sock.end();
                return;
            }
            if (mode === "malformed") {
                sock.write("not-json\n");
                return;
            }
            if (mode === "err") {
                sock.write(
                    `${JSON.stringify({
                        jsonrpc: "2.0",
                        id,
                        error: {
                            code: -32011,
                            message: errorBody.message,
                            data: { code: errorBody.code },
                        },
                    })}\n`,
                );
                return;
            }
            const reply = {
                jsonrpc: "2.0",
                result: { ...((result as object) ?? {}), echo: req.params ?? null },
                id,
            };
            sock.write(`${JSON.stringify(reply)}\n`);
        });
        sock.on("error", () => {});
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => resolve());
    });
    return {
        endpoint: socketPath,
        close: () =>
            new Promise<void>((resolve) => {
                // closeAllConnections drops any in-flight sockets
                // immediately so server.close() doesn't wait for them
                // to drain — important for the timeout suite where the
                // silent server has a half-open connection from the
                // client that already timed out. The cast keeps the
                // runtime guard; @types/node@22 does not declare the
                // method on `net.Server` so the compiler cannot help us.
                (server as { closeAllConnections?: () => void }).closeAllConnections?.();
                for (const s of openSockets) s.destroy();
                server.close(() => resolve());
            }),
    };
}

describe("controlRequest — happy path", () => {
    let endpoint = "";
    let closeServer: () => Promise<void> = async () => {};

    before(async () => {
        const s = await startServer("ok", { version: "0.1.2", pid: 1234, uptime_s: 42 });
        endpoint = s.endpoint;
        closeServer = s.close;
    });
    // Must wrap: `after(closeServer)` would capture the initial no-op, since
    // the hook argument is evaluated at registration time — before `before`
    // reassigns it. That leaked a listening server per suite and kept the
    // event loop alive until the runner's timeout.
    after(() => closeServer());

    it("resolves with the server's result", async () => {
        const result = await controlRequest(endpoint, "control.ping", { timeoutMs: 1000 });
        assert.deepEqual(result, { version: "0.1.2", pid: 1234, uptime_s: 42, echo: null });
    });

    it("round-trips the params payload when provided", async () => {
        const result = await controlRequest(endpoint, "control.ping", {
            timeoutMs: 1000,
            params: { hello: "world" },
        });
        assert.deepEqual(result, {
            version: "0.1.2",
            pid: 1234,
            uptime_s: 42,
            echo: { hello: "world" },
        });
    });
});

describe("controlRequest — error reply", () => {
    let endpoint = "";
    let closeServer: () => Promise<void> = async () => {};

    before(async () => {
        const s = await startServer("err", undefined, { code: "busy", message: "daemon busy" });
        endpoint = s.endpoint;
        closeServer = s.close;
    });
    after(() => closeServer());

    it("rejects with method-labelled error", async () => {
        await assert.rejects(
            controlRequest(endpoint, "control.shutdown", { timeoutMs: 1000 }),
            (err: Error) => {
                assert.match(err.message, /control\.shutdown: busy: daemon busy/);
                return true;
            },
        );
    });
});

describe("controlRequest — connection refused", () => {
    it("rejects with method-labelled underlying error", async () => {
        const missing = join(tmpDir, `missing-${Date.now()}.sock`);
        await assert.rejects(
            controlRequest(missing, "control.ping", { timeoutMs: 1000 }),
            (err: Error) => {
                assert.match(err.message, /^control\.ping:/);
                assert.ok(
                    err.message.includes("ENOENT") || err.message.includes("ECONNREFUSED"),
                    `unexpected message: ${err.message}`,
                );
                return true;
            },
        );
    });
});

describe("controlRequest — timeout", () => {
    it("rejects with '<method> timed out after <ms>ms'", async () => {
        const { endpoint, close } = await startServer("silent");
        try {
            await assert.rejects(
                controlRequest(endpoint, "control.shutdown", { timeoutMs: 100 }),
                (err: Error) => {
                    assert.match(err.message, /control\.shutdown timed out after 100ms/);
                    return true;
                },
            );
        } finally {
            await close();
        }
    });
});

describe("controlRequest — malformed reply", () => {
    let endpoint = "";
    let closeServer: () => Promise<void> = async () => {};

    before(async () => {
        const s = await startServer("malformed");
        endpoint = s.endpoint;
        closeServer = s.close;
    });
    after(() => closeServer());

    it("rejects with 'malformed reply'", async () => {
        await assert.rejects(
            controlRequest(endpoint, "control.ping", { timeoutMs: 1000 }),
            (err: Error) => {
                assert.match(err.message, /control\.ping: malformed reply:/);
                return true;
            },
        );
    });
});

describe("controlRequest — socket closes before reply", () => {
    let endpoint = "";
    let closeServer: () => Promise<void> = async () => {};

    before(async () => {
        const s = await startServer("drop");
        endpoint = s.endpoint;
        closeServer = s.close;
    });
    after(() => closeServer());

    it("rejects with 'socket closed before reply'", async () => {
        await assert.rejects(
            controlRequest(endpoint, "control.ping", { timeoutMs: 1000 }),
            (err: Error) => {
                assert.match(err.message, /control\.ping: socket closed before reply/);
                return true;
            },
        );
    });
});

describe("frameDispatcher", () => {
    it("rejectWorkspacePending rejects only the disconnected workspace", async () => {
        const dispatcher = new FrameDispatcher();
        const first = dispatcher.registerPending("first", "/workspace/a");
        const second = dispatcher.registerPending("second", "/workspace/b");

        dispatcher.rejectWorkspacePending("/workspace/a", new Error("sidecar exited"));
        dispatcher.handleFrame({ jsonrpc: "2.0", id: "second", result: "ok" });

        await assert.rejects(first, /sidecar exited/);
        assert.equal(await second, "ok");
    });

    it("preserves the session sequence on a push frame", () => {
        const dispatcher = new FrameDispatcher();
        let received: unknown;
        dispatcher.onPush((push) => {
            received = push;
        });

        dispatcher.handleFrame({
            jsonrpc: "2.0",
            method: "session.attached",
            workspace: "/workspace",
            session: "session",
            seq: 7,
            params: {},
        });

        assert.deepEqual(received, {
            jsonrpc: "2.0",
            method: "session.attached",
            workspace: "/workspace",
            session: "session",
            seq: 7,
            params: {},
            sessionKind: undefined,
        });
    });

    it("rejects malformed JSON-RPC 2.0 frames as unknownFrame", () => {
        const dispatcher = new FrameDispatcher();
        const warns: unknown[] = [];
        dispatcher.onWarning((w) => warns.push(w));
        let pushed = 0;
        dispatcher.onPush(() => {
            pushed++;
        });

        dispatcher.handleFrame(null);
        dispatcher.handleFrame({ id: "1", result: "missing-version" });
        dispatcher.handleFrame({ jsonrpc: "2.0", id: "1", result: "a", error: { code: -1 } });
        dispatcher.handleFrame({ jsonrpc: "2.0", id: "1", method: "session.attached", params: {} });

        assert.equal(pushed, 0);
        assert.equal(warns.length, 4);
    });
});
