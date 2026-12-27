/**
 * Shared TacoToolContext injected by harness per turn (workspace, self-RPC entry, optional actor, plus pi ExecutionToolContext.env) so tools read per-turn state instead of constructor closures — replaces old MemoryToolDeps/JobsToolDeps threading in schema.
 * pi calls execute(id, params, onUpdate, toolContext, invocation, context): params 5/6 (invocation replay memo, context.abortSignal since pi strips signal from toolContext) typed unknown when declared only for positional access.
 */

import type { TacoToolContext as ExtensionToolContext } from "@taco-ai/extension-api";
import type {
    ImFsToolsVerdict,
    RpcMethodName,
    RpcMethodParams,
    RpcMethodResult,
    SupportedLocale,
    WorkspaceId,
} from "@taco-ai/protocol";
import type { NodeExecutionEnv } from "../runtime/pi/node.ts";
import type { Actor } from "../scheduler/types.ts";
import type { WorktreeStart } from "../worktree/worktreeContext.ts";

/**
 * In-process self-RPC outbound. Mirrors the shape of every cross-process
 * `call(client, method, params)` so the tool layer is identical for both.
 * `workspace` is included for parity with the wire surface even though
 * today every tool passes the session's own cwd.
 */
export type SelfRpcCall = <M extends RpcMethodName>(
    method: M,
    workspace: WorkspaceId,
    params: NoInfer<RpcMethodParams<M>>,
) => Promise<RpcMethodResult<M>>;

/**
 * The part of the tool context the WORKSPACE supplies: the execution
 * environment and the in-process RPC entry. The session identity is added
 * on top by the attached session (see `TacoToolContext`).
 */
export interface TacoToolContextBase {
    /** pi execution env (fs + shell). Required — read / write / shell read it. */
    env: NodeExecutionEnv;
    /** Workspace routing key (local path, `im://…`, or `bot://…`) — every
     *  self-RPC call's `workspace` parameter. */
    workspace: WorkspaceId;
    /** In-process self-RPC entry. `undefined` when the workspace has no
     *  dispatchRpc (admin / tests) — tools that need it skip themselves. */
    call?: SelfRpcCall;
    /** Scope identity for jobs.* RPCs (`im` by channel/peer, `ide` by non-IM
     *  workspace routing key). `undefined` disables scope enforcement (admin /
     *  test workspaces); JobsController treats undefined actor as "see everything". */
    actor?: Actor;
    /**
     * True when the workspace's IM policy denies all filesystem tools. Resident
     * fs tools are removed from the tool list; a deferred fs tool that was
     * loaded anyway (PDF) reads this to refuse. Absent for local workspaces
     * and for IM workspaces that allow read or write fs tools.
     */
    fsToolsDenied?: boolean;
    /**
     * Full IM filesystem tool verdict (`deny` | `read-only` | `allow`) when
     * running under an IM workspace policy. `read-only` keeps read/search tools
     * while denying write tools and `publishArtifact`.
     */
    fsToolsMode?: ImFsToolsVerdict;
    /** Present only when the server supports managed, session-preserving handoff. */
    worktreeStart?: WorktreeStart;
}

export interface TacoToolContext
    extends TacoToolContextBase,
        Pick<ExtensionToolContext, "sessionId" | "sessionKind" | "isIm"> {
    /** Effective UI locale for the calling session, when known. */
    readonly uiLocale?: SupportedLocale;
}
