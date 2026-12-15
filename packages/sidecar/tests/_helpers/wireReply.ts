/**
 * Test-only view of a wire response.
 *
 * The wire is JSON-RPC 2.0 (`result` / `error`), while assertions written
 * against the previous envelope use `ok` / `error.code`. Converting at the
 * transport helper keeps those assertions readable without weakening the
 * protocol types.
 */

import { type RpcResponse, readRpcErrorCode } from "@taco-ai/protocol";
import type { CommandResponse } from "../../src/server/rpcTypes.ts";

export function asCommandResponse(frame: RpcResponse): CommandResponse {
    if ("result" in frame) return { id: frame.id, ok: true, result: frame.result };
    return {
        id: frame.id,
        ok: false,
        error: {
            code: readRpcErrorCode(frame.error) ?? String(frame.error.code),
            message: frame.error.message,
            data: frame.error.data,
        },
    };
}

/** Serialize an in-process call into a wire request line. */
export function wireLine(call: object): string {
    return JSON.stringify({ jsonrpc: "2.0", ...call });
}
