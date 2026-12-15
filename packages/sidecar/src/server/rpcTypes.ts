/** Response envelope for in-process RPC calls (`dispatchRpc`, `handleRpcRequest`). */
import type { RpcId } from "@taco-ai/protocol";

/**
 * In-process responses keep the `ok` discriminant and semantic string error
 * code; `ConnectionServer` converts them to JSON-RPC 2.0 frames at the wire
 * boundary. IM ingress, the scheduler and tools call this path directly and
 * are not on the wire.
 */
export type CommandResponse =
    | { id: RpcId; ok: true; result: unknown }
    | { id: RpcId | null; ok: false; error: { code: string; message: string; data?: unknown } };
