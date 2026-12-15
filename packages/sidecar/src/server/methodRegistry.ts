/**
 * Registers handlers against the protocol's params/result types and schema.
 * Params are derived from that schema; explicit Type.Unsafe pins remain trust
 * boundaries. Validation checks raw input without casting or stripping fields.
 * Handlers retain semantic checks (permissions, state, conflicts, open bodies).
 * Client scope and server ensureWorkspace are separate: workspace.ensure,
 * workspace.dispose and workspace.associations.resolve need no runtime up front.
 * Mutations marked command use process-scoped commandId deduplication with
 * byte-exact JSON.stringify(params) fingerprints and bounded settled records.
 */

import type { RpcId, WorkspaceId } from "@taco-ai/protocol";
import {
    ErrorCodes,
    RPC,
    type RpcContractKey,
    type RpcParams,
    type RpcResult,
    rpcContract,
    rpcSchemas,
} from "@taco-ai/protocol";
import { DomainError } from "../lib/domainError.ts";
import type { ServerRpcSurface } from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";

export interface MethodCtx<P, EnsureWorkspace extends boolean = true> {
    readonly id: RpcId;
    readonly workspace: EnsureWorkspace extends true ? WorkspaceRuntime : undefined;
    readonly cwd: WorkspaceId;
    readonly server: ServerRpcSurface;
    readonly params: P;
    /** Absent for in-process callers, which hold no attach reference. */
    readonly connectionId?: string;
}

/**
 * A method handler.
 *
 * `R` is the result type the contract declares for the method. It is not
 * `unknown`: the registry stores handlers generically, but a handler that
 * returns the wrong shape is rejected where it is registered.
 */
export type MethodHandler<P, R, EnsureWorkspace extends boolean = true> = (
    ctx: MethodCtx<P, EnsureWorkspace>,
) => Promise<R>;

interface RegisteredMethod {
    ensureWorkspace: boolean;
    options: RegisterMethodOptions;
    routeParam: "workspace" | "cwd" | undefined;
    /** Params validator, taken from the contract table so it cannot be paired with the wrong method. */
    schema: unknown;
    handler: AnyMethodHandler;
}

type AnyMethodHandler = MethodHandler<unknown, unknown, boolean>;

export interface RegisterMethodOptions {
    /** Mutating command; identical commandId values are deduplicated by SidecarServer. */
    command?: boolean;
    /** Starts an exclusive model turn for params.workspace + params.sessionId. */
    turnStart?: boolean;
}

const registry = new Map<string, RegisteredMethod>();

/**
 * Registers one method.
 *
 * `key` names a row in the protocol contract table. The handler's params
 * and result types are checked against that row: a handler that reads a
 * field the contract does not declare, or returns a different shape, fails
 * to compile here.
 *
 * The registry itself is keyed by the wire method name, because that is what
 * the dispatcher looks up.
 */
export function registerMethod<K extends RpcContractKey, EnsureWorkspace extends boolean>(
    key: K,
    ensureWorkspace: EnsureWorkspace,
    handler: MethodHandler<RpcParams<K>, RpcResult<K>, NoInfer<EnsureWorkspace>>,
    options: RegisterMethodOptions = {},
): void {
    registry.set(RPC[key], {
        ensureWorkspace,
        options,
        routeParam: rpcContract[key].routeParam,
        schema: rpcSchemas[key],
        handler: handler as AnyMethodHandler,
    });
}

/** Server surfaces that may be absent; only these accept a service guard. */
type OptionalServiceKey = {
    [K in keyof ServerRpcSurface]: undefined extends ServerRpcSurface[K] ? K : never;
}[keyof ServerRpcSurface];

export interface RegisterServiceMethodOptions<EnsureWorkspace extends boolean>
    extends RegisterMethodOptions {
    ensureWorkspace?: EnsureWorkspace;
    /** Complete message used when the service is absent. Defaults to `${service} service unavailable`. */
    serviceLabel?: string;
    /** Wire code used when the service is absent. Defaults to `internal`. */
    serviceErrorCode?: string;
}

/**
 * Registers a method whose body is "resolve an optional service, then call it".
 *
 * The guard and its wire error are written once instead of at every call site,
 * and the handler receives the narrowed service so it never re-checks.
 */
export function registerServiceMethod<
    K extends RpcContractKey,
    S extends OptionalServiceKey & keyof ServerRpcSurface,
    EnsureWorkspace extends boolean = false,
>(
    key: K,
    service: S,
    handler: (
        ctx: MethodCtx<RpcParams<K>, EnsureWorkspace> & {
            readonly service: NonNullable<ServerRpcSurface[S]>;
        },
    ) => RpcResult<K> | Promise<RpcResult<K>>,
    options: RegisterServiceMethodOptions<EnsureWorkspace> = {},
): void {
    const {
        ensureWorkspace = false as EnsureWorkspace,
        serviceLabel = `${service} service unavailable`,
        serviceErrorCode = ErrorCodes.Internal,
        ...methodOptions
    } = options;
    registerMethod(
        key,
        ensureWorkspace,
        async (ctx) => {
            const serviceValue = ctx.server[service];
            if (!serviceValue) {
                throw new RpcHandlerError(serviceErrorCode, serviceLabel);
            }
            return handler({
                ...ctx,
                service: serviceValue as NonNullable<ServerRpcSurface[S]>,
            });
        },
        methodOptions,
    );
}

/**
 * Registers a method that is not part of the wire contract.
 *
 * Tests use this to stand up a probe method without adding it to the
 * published contract. Production methods belong in the contract table and
 * should use {@link registerMethod} so their types stay checked.
 */
export function registerAdhocMethod(
    method: string,
    ensureWorkspace: false,
    handler: MethodHandler<unknown, unknown, false>,
    options: RegisterMethodOptions = {},
): void {
    registry.set(method, {
        ensureWorkspace,
        options,
        routeParam: undefined,
        schema: undefined,
        handler: handler as AnyMethodHandler,
    });
}

export function getRegisteredMethod(name: string): RegisteredMethod | undefined {
    return registry.get(name);
}

/** All registered method names — sorted. Used to populate hello capabilities. */
export function listRegisteredMethods(): string[] {
    return [...registry.keys()].sort();
}

/** Handlers throw RpcHandlerError to carry code/message; dispatch turns it into RpcResponse.error */
export class RpcHandlerError extends DomainError {
    get code(): string {
        return this.rpcCode;
    }
}
