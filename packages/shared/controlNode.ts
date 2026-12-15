/**
 * controlNode — minimal JSON-RPC client for the sidecar's control socket.
 *
 * A separate NDJSON stream from the data channel (one JSON-RPC 2.0 object
 * per line):
 *
 *   Request:  {"jsonrpc": "2.0", "method": "control.X", "params"?: ..., "id": <number>}
 *   Response: {"jsonrpc": "2.0", "result": ..., "id": <number>}
 *              | {"jsonrpc": "2.0", "error": {"code", "message", "data"?: ...}, "id": <number>}
 *
 * Separate because a stuck / half-closed data socket must not block the
 * liveness check (`control.ping`) or shutdown (`control.shutdown`).
 *
 * The timeout closes the socket, so a slow / unresponsive daemon does not
 * leak file descriptors.
 */

import { connect, type Socket } from "node:net";

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_ID = 1;

export interface ControlRequestOptions {
    /** Optional RPC params payload — included as `params` in the wire frame. */
    params?: unknown;
    /** Total wait for one reply. Default 3s; status uses 2s, stop uses 3s. */
    timeoutMs?: number;
    /** Request id — defaults to 1, matching the previous per-caller shape. */
    id?: number;
}

/**
 * Send one `control.<method>` request and resolve with the reply's
 * `result`. Rejects with an `Error` labelled with the method name when:
 *   - the socket cannot connect (ECONNREFUSED / ENOENT / ...)
 *   - the reply is malformed JSON
 *   - the reply carries an `error` field
 *   - the socket closes before any reply
 *   - the timeout elapses with no reply
 */
export function controlRequest(
    socketPath: string,
    method: string,
    options: ControlRequestOptions = {},
): Promise<unknown> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const id = options.id ?? DEFAULT_ID;
    const frame: { jsonrpc: "2.0"; method: string; id: number; params?: unknown } = {
        jsonrpc: "2.0",
        method,
        id,
    };
    if (options.params !== undefined) frame.params = options.params;

    return new Promise((resolve, reject) => {
        const sock: Socket = connect(socketPath);
        let buf = "";
        let settled = false;
        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            sock.destroy();
            fn();
        };
        const timer = setTimeout(() => {
            finish(() => reject(new Error(`${method} timed out after ${timeoutMs}ms`)));
        }, timeoutMs);

        sock.once("error", (err) => {
            finish(() => reject(new Error(`${method}: ${err.message}`)));
        });
        sock.once("connect", () => {
            sock.write(`${JSON.stringify(frame)}\n`);
        });
        sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl < 0) return;
            const line = buf.slice(0, nl);
            try {
                const parsed: unknown = JSON.parse(line);
                // Tolerate a missing `jsonrpc` field so `taco stop` can still
                // reap a pre-3.0 daemon during upgrade, but enforce plain-object
                // shape, matching id, and strict result/error exclusivity.
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    finish(() => reject(new Error(`${method}: malformed reply: expected object`)));
                    return;
                }
                const reply = parsed as {
                    id?: unknown;
                    result?: unknown;
                    error?: {
                        code?: unknown;
                        message?: unknown;
                        data?: { code?: string };
                    };
                };
                const hasResult = "result" in reply;
                const hasError = "error" in reply;
                if (reply.id !== id || hasResult === hasError) {
                    finish(() =>
                        reject(new Error(`${method}: malformed reply: invalid response envelope`)),
                    );
                    return;
                }
                if (hasError) {
                    const error = reply.error;
                    if (!error || typeof error !== "object" || Array.isArray(error)) {
                        finish(() =>
                            reject(new Error(`${method}: malformed reply: invalid error body`)),
                        );
                        return;
                    }
                    const code = error.data?.code ?? String(error.code);
                    finish(() => reject(new Error(`${method}: ${code}: ${error.message}`)));
                } else {
                    finish(() => resolve(reply.result));
                }
            } catch (err) {
                finish(() => reject(new Error(`${method}: malformed reply: ${String(err)}`)));
            }
        });
        // 'end' fires when the remote half-closes the connection (FIN
        // received). On a graceful server-side end() we observe end
        // before close — close fires only after the local socket drains,
        // which can race with the test runner. Handling both gives a
        // deterministic close-before-reply rejection.
        sock.on("end", () => {
            if (!settled) {
                finish(() => reject(new Error(`${method}: socket closed before reply`)));
            }
        });
        sock.on("close", () => {
            if (!settled) {
                finish(() => reject(new Error(`${method}: socket closed before reply`)));
            }
        });
    });
}
