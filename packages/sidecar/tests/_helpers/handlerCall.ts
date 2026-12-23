/**
 * invokeHandler — calls registered RPC handler with minimal MethodCtx (caller supplies workspace when needed, cwd undefined, default server is real host).
 * Validates params through registered schema first exactly as server dispatch does — without it tests could pass payloads wire would reject, making handler shape checks look load-bearing.
 */

import { Value } from "typebox/value";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import {
    getRegisteredMethod,
    type MethodCtx,
    RpcHandlerError,
} from "../../src/server/methodRegistry.ts";
import { SidecarServer } from "../../src/server/server.ts";

export async function callMethod<T = unknown>(
    name: string,
    args: {
        server?: unknown;
        params?: unknown;
        workspace?: unknown;
        /** Resolved workspace id; handlers that key state by workspace read this. */
        cwd?: unknown;
    } = {},
): Promise<T> {
    const reg = getRegisteredMethod(name);
    if (!reg) throw new Error(`unregistered: ${name}`);
    if (reg.schema) {
        const errors = [...Value.Errors(reg.schema, args.params)];
        if (errors.length > 0) {
            const details = errors.map((e) => `${e.instancePath || "/"} (${e.message})`).join("; ");
            throw new RpcHandlerError("invalid_params", `parameter validation failed: ${details}`);
        }
    }
    const ownedServer =
        args.server === undefined
            ? new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) })
            : undefined;
    const ctx: MethodCtx<unknown> = {
        id: "test",
        workspace: args.workspace as never,
        cwd: args.cwd as never,
        server: (args.server ?? ownedServer) as never,
        params: args.params,
    };
    try {
        return (await reg.handler(ctx)) as T;
    } finally {
        await ownedServer?.stop();
    }
}
