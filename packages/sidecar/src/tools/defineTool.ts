/**
 * Small result and self-RPC tool helpers shared across `tools/`.
 */

import type { RpcMethodName, RpcMethodParams, RpcMethodResult } from "@taco-ai/protocol";
import type { TSchema } from "typebox";
import type { AgentHarnessTool } from "../runtime/pi/types.ts";
import type { SelfRpcCall, TacoToolContext } from "./context.ts";

interface TextToolResult<TDetails = unknown> {
    content: { type: "text"; text: string }[];
    details: TDetails;
}

/** Text block + details — the shape every tool returns. */
export function textResult<TDetails = unknown>(
    text: string,
    details?: TDetails,
): TextToolResult<TDetails> {
    return { content: [{ type: "text", text }], details: details as TDetails };
}

/** Pretty-printed JSON text with the raw value as details. */
export function jsonResult<TDetails>(details: TDetails, text?: string): TextToolResult<TDetails> {
    return { content: [{ type: "text", text: text ?? JSON.stringify(details, null, 2) }], details };
}

interface SelfRpcToolSpec<M extends RpcMethodName, TInput> {
    name: string;
    /** Doubles as `description` prefix and `taco.promptSummary`. */
    summary: string;
    mutates: boolean;
    schema: TSchema;
    rpcMethod: M;
    buildParams: (input: TInput, ctx: TacoToolContext) => RpcMethodParams<M>;
    render: (input: TInput, result: RpcMethodResult<M>, ctx: TacoToolContext) => string;
    /** Runs the call; defaults to `call(method, workspace, {...params, actor})`. */
    invoke?: (
        input: TInput,
        ctx: TacoToolContext,
        call: SelfRpcCall,
    ) => Promise<RpcMethodResult<M>>;
}

/** Tool whose body is a single self-RPC call plus a text renderer. */
export function defineSelfRpcTool<M extends RpcMethodName, TInput>(
    spec: SelfRpcToolSpec<M, TInput>,
): AgentHarnessTool<TacoToolContext> {
    return {
        name: spec.name,
        label: spec.name,
        description: `${spec.summary}\n\nBacked by ${spec.rpcMethod}.`,
        parameters: spec.schema as unknown as AgentHarnessTool<TacoToolContext>["parameters"],
        executionMode: "sequential",
        taco: {
            promptSummary: spec.summary,
            mutates: spec.mutates,
        },
        async execute(
            _toolCallId: string,
            input: TInput,
            _onUpdate: unknown,
            ctx: TacoToolContext,
        ) {
            const { call } = ctx;
            if (!call) {
                throw new Error(`${spec.rpcMethod}: no self-RPC dispatcher in this workspace`);
            }
            const result = spec.invoke
                ? await spec.invoke(input, ctx, call)
                : await call(spec.rpcMethod, ctx.workspace, {
                      ...spec.buildParams(input, ctx),
                      actor: ctx.actor,
                  } as RpcMethodParams<M>);
            return textResult(spec.render(input, result, ctx), result);
        },
    };
}
