/**
 * Control channel — a small JSON-RPC over the control socket for out-of-band
 * daemon management: `control.ping` (liveness) and `control.shutdown`.
 *
 * One JSON object per line, no length prefix — the data channel's framing, on
 * a separate socket so a stuck UI socket can't block liveness pings.
 */

import type { Socket } from "node:net";
import * as readline from "node:readline";
import { ErrorCodes, JsonRpcErrorCodes, type RpcId } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { sidecarVersion } from "../runtime/runtimeResources.ts";

const log = createLogger("sidecar.control");

/** Sidecar protocol version + code version; returned by control.ping. */
interface PingResult {
    /** Running sidecar's code version. Launchers compare it against the
     *  version they would spawn and reap on mismatch — the value must be
     *  real in bundles too, so it comes from `runtimeResources.sidecarVersion`
     *  (esbuild define) rather than a node_modules lookup, which resolves
     *  nowhere in a bundled runtime and used to answer "0.0.0". */
    version: string;
    protocol: number;
    uptime_s: number;
    pid: number;
}

interface ControlRequest {
    jsonrpc?: unknown;
    method?: unknown;
    id?: unknown;
}

const SIDECAR_PROTOCOL = 1;
const startEpoch = Date.now();

interface ControlReplyOk {
    jsonrpc: "2.0";
    result: unknown;
    id: RpcId;
}
interface ControlReplyErr {
    jsonrpc: "2.0";
    error: { code: number; message: string; data: { code: string } };
    id: RpcId | null;
}

function replyOk(socket: Socket, id: RpcId, result: unknown): void {
    const reply: ControlReplyOk = { jsonrpc: "2.0", result, id };
    socket.write(`${JSON.stringify(reply)}\n`);
}

function replyErr(
    socket: Socket,
    id: RpcId | null,
    code: number,
    semantic: string,
    message: string,
): void {
    const reply: ControlReplyErr = {
        jsonrpc: "2.0",
        error: { code, message, data: { code: semantic } },
        id,
    };
    socket.write(`${JSON.stringify(reply)}\n`);
}

/** Dispatch a single control request. Returns true if the socket should be
 *  closed after replying (e.g. control.shutdown), false otherwise. */
async function dispatch(
    socket: Socket,
    method: string,
    id: RpcId,
    onShutdown: () => void | Promise<void>,
): Promise<boolean> {
    switch (method) {
        case "control.ping": {
            const result: PingResult = {
                version: sidecarVersion(),
                protocol: SIDECAR_PROTOCOL,
                uptime_s: Math.round((Date.now() - startEpoch) / 1000),
                pid: process.pid,
            };
            replyOk(socket, id, result);
            return false;
        }

        case "control.shutdown": {
            replyOk(socket, id, { ok: true });
            // Defer to let the reply flush before we exit. The caller is
            // responsible for draining the socket (or we just let the OS
            // close it on process exit).
            setImmediate(() => {
                void onShutdown();
            });
            return true;
        }

        default: {
            replyErr(
                socket,
                id,
                JsonRpcErrorCodes.MethodNotFound,
                ErrorCodes.UnknownMethod,
                `unknown control method: ${method}`,
            );
            return false;
        }
    }
}

/** Bind a control channel handler to the given socket. Returns the readline
 *  interface so the caller can close it on shutdown. */
export function handleControlChannel(
    socket: Socket,
    onShutdown: () => void | Promise<void>,
): readline.Interface {
    const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
    rl.on("line", (line) => {
        if (line.trim().length === 0) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch (err) {
            log.warn(`malformed control request: ${String(err)}`);
            replyErr(
                socket,
                null,
                JsonRpcErrorCodes.ParseError,
                ErrorCodes.ParseError,
                "invalid JSON",
            );
            return;
        }
        // `JSON.parse("null")` succeeds. Reading `.id` on it throws, and a
        // throw in the readline callback is an uncaught exception.
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            replyErr(
                socket,
                null,
                JsonRpcErrorCodes.InvalidRequest,
                ErrorCodes.InvalidRequest,
                "request must be an object",
            );
            return;
        }
        const req = parsed as ControlRequest;
        const id = typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
        if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
            log.warn("control request missing jsonrpc or method field");
            replyErr(
                socket,
                id,
                JsonRpcErrorCodes.InvalidRequest,
                ErrorCodes.InvalidRequest,
                "control request must be JSON-RPC 2.0 with a method",
            );
            return;
        }
        if (!("id" in req)) return;
        if (id === null) {
            replyErr(
                socket,
                null,
                JsonRpcErrorCodes.InvalidRequest,
                ErrorCodes.InvalidRequest,
                '"id" must be a string or number',
            );
            return;
        }
        dispatch(socket, req.method, id, onShutdown).catch((err) => {
            log.error(`control dispatch failed: ${err?.stack ?? err}`);
        });
    });
    rl.on("error", (err) => log.warn(`control readline error: ${err.message}`));
    socket.on("error", (err) => log.warn(`control socket error: ${err.message}`));
    return rl;
}
