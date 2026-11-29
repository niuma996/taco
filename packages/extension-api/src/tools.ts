import type { AgentHarnessTool, ExecutionToolContext } from "@taco-ai/pi-harness";
import type { SessionId, WorkspaceId } from "@taco-ai/protocol";
import type { TSchema } from "typebox";

/** Per-call context provided by the host to extension tools. */
export interface TacoToolContext {
    readonly env: ExecutionToolContext["env"];
    readonly workspace: WorkspaceId;
    readonly sessionId: SessionId;
    readonly sessionKind: "main" | "subagent";
    readonly isIm: boolean;
    /** True when IM policy denies filesystem tools. */
    readonly fsToolsDenied?: boolean;
}

/** Tool callable by Taco, optionally carrying prompt and mutation metadata. */
export type TacoTool<
    TContext extends TacoToolContext = TacoToolContext,
    TParameters extends TSchema = TSchema,
    TDetails = unknown,
> = AgentHarnessTool<TContext, TParameters, TDetails> & { readonly taco?: TacoToolMetadata };

export interface TacoToolMetadata {
    /** One-paragraph prose (≤ 350 chars). Should explain *when* to use this
     *  tool vs. a sibling, not re-state the schema description verbatim. */
    readonly promptSummary?: string;
    /** Whether this tool mutates workspace state. Drives the
     *  `[read-only]` / `[mutates]` tag in the system prompt. Defaults to
     *  `true` when omitted — failure mode is conservative (model treats
     *  unknown tools as mutating). */
    readonly mutates?: boolean;
    /** Whether this tool is destructive / hard to reverse (e.g. overwrite,
     *  delete, raw shell). Shown as an additional `[destructive]` tag in the
     *  routing guide and may feed the permission layer. Defaults to false. */
    readonly destructive?: boolean;
    /** Whether this tool ends the turn to wait for a user answer or approval
     *  (e.g. `askUser`, `planExit`). Read-only tools marked `awaitsUser` are
     *  called out as exceptions to read-only batching in the routing guide.
     *  Defaults to false. */
    readonly awaitsUser?: boolean;
}

export interface PathArg {
    /** Top-level input key holding the path. */
    readonly key: string;
    /** The value is an array of paths rather than a single one. */
    readonly many?: boolean;
}

export interface FileAccess {
    /** Path arguments the tool reads. An empty list marks a filesystem reader with no path argument. */
    readonly reads?: readonly PathArg[];
    /** Required string argument naming the write target (a file, or for pdfSplit a directory). */
    readonly write?: string;
}
