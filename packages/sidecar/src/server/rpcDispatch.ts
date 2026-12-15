/**
 * RPC admission, schema validation, idempotency gating, and workspace-route
 * dispatch extracted from `SidecarServer`.
 */

import {
    asWorkspaceId,
    ErrorCodes,
    RPC,
    type RpcCall,
    type RpcValidationErrorData,
    type RpcValidationIssue,
    WORKSPACE_ANY,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { Value } from "typebox/value";
import type { ServerRpcSurface } from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import type { CommandIdempotencyGate } from "./commandIdempotency.ts";
import { getRegisteredMethod, type MethodCtx } from "./methodRegistry.ts";
import {
    err,
    getTurnKey,
    normalizeError,
    ok,
    toCommandOutcome,
    withRequestId,
} from "./rpcResponse.ts";
import type { CommandResponse } from "./rpcTypes.ts";
import { parseJsonPointer } from "./validation.ts";
import type { WorkspaceCleanupGate } from "./workspaceCleanupGate.ts";

export interface RpcDispatchHost {
    readonly idempotency: CommandIdempotencyGate;
    readonly cleanupGate: WorkspaceCleanupGate;
    readonly server: ServerRpcSurface;
    ensureWorkspace(cwd: WorkspaceId): Promise<WorkspaceRuntime>;
}

const CLEANUP_GATE_BYPASS_METHODS: ReadonlySet<string> = new Set([
    RPC.workspaceCleanup,
    RPC.workspaceCleanupPreview,
    RPC.worktreeRemove,
    RPC.worktreeCleanup,
]);

export class RpcDispatcher {
    constructor(private readonly host: RpcDispatchHost) {}

    /**
     * Route an `RpcCall` through the method registry, TypeBox schema
     * validation, command-idempotency gate, workspace cleanup admission gate,
     * and error normalization.
     */
    async handle(req: RpcCall, connectionId?: string): Promise<CommandResponse> {
        const reg = getRegisteredMethod(req.method);
        if (!reg) {
            return err(req.id, ErrorCodes.UnknownMethod, `unknown method: ${req.method}`);
        }

        // Schema validation — only when the registration declared a typebox
        // schema. Failures short-circuit with `invalid_params` carrying the
        // JSON-pointer paths so clients and logs can diagnose the offending
        // field without exposing the raw request payload.
        if (reg.schema) {
            const errors = Value.Errors(reg.schema, req.params);
            if (errors.length > 0) {
                const issues: RpcValidationIssue[] = errors.map((e) => ({
                    path: parseJsonPointer(e.instancePath),
                    message: e.message ?? "validation error",
                    schema: e.schemaPath,
                }));
                return err(req.id, ErrorCodes.InvalidParams, "parameter validation failed", {
                    issues,
                } satisfies RpcValidationErrorData);
            }
        }

        if (!reg.options.command || req.commandId === undefined) {
            return await this.execute(req, reg, connectionId);
        }
        if (typeof req.commandId !== "string" || req.commandId.length === 0) {
            return err(req.id, ErrorCodes.InvalidParams, "commandId must be a non-empty string");
        }

        // Key/fingerprint extraction stays here (the gate knows nothing
        // about RpcCall); error frames are minted here too — their
        // message strings are wire contract asserted verbatim by
        // commandIdempotency.test.ts.
        const key = `${req.method}\u0000${req.commandId}`;
        const fingerprint = JSON.stringify(req.params ?? null);
        const turnKey = reg.options.turnStart ? getTurnKey(req.params) : undefined;
        const result = this.host.idempotency.run(key, fingerprint, turnKey, () =>
            this.execute(req, reg, connectionId).then(toCommandOutcome),
        );
        if (result === "conflict") {
            return err(
                req.id,
                ErrorCodes.CommandIdConflict,
                "commandId was already used with different request parameters",
            );
        }
        if (result === "busy") {
            return err(
                req.id,
                ErrorCodes.SessionBusy,
                "a turn command is already active for this session",
            );
        }
        return withRequestId(req.id, await result);
    }

    private async execute(
        req: RpcCall,
        reg: NonNullable<ReturnType<typeof getRegisteredMethod>>,
        connectionId?: string,
    ): Promise<CommandResponse> {
        const params = (req.params ?? {}) as Record<string, unknown>;
        const cwd = params[reg.routeParam ?? "workspace"];
        if (typeof cwd !== "string" || CLEANUP_GATE_BYPASS_METHODS.has(req.method)) {
            return this.executeAdmitted(req, reg, connectionId);
        }
        try {
            return await this.host.cleanupGate.run(cwd, () =>
                this.executeAdmitted(req, reg, connectionId),
            );
        } catch (error) {
            return normalizeError(req.id, error);
        }
    }

    private async executeAdmitted(
        req: RpcCall,
        reg: NonNullable<ReturnType<typeof getRegisteredMethod>>,
        connectionId?: string,
    ): Promise<CommandResponse> {
        try {
            let workspace: WorkspaceRuntime | undefined;
            let cwd: WorkspaceId = WORKSPACE_ANY;
            if (reg.routeParam) {
                const params = (req.params ?? {}) as Record<string, unknown>;
                const route = params[reg.routeParam];
                if (typeof route !== "string" || route.length === 0) {
                    return err(
                        req.id,
                        ErrorCodes.InvalidParams,
                        `missing required field: ${reg.routeParam}`,
                    );
                }
                // "*" is the process-level broadcast sentinel, not a workspace path.
                if (route === WORKSPACE_ANY) {
                    return err(req.id, ErrorCodes.InvalidParams, `invalid ${reg.routeParam}`);
                }
                cwd = asWorkspaceId(route);
            }
            if (reg.ensureWorkspace) {
                if (!reg.routeParam) {
                    return err(
                        req.id,
                        ErrorCodes.InvalidParams,
                        `missing required field: ${reg.routeParam ?? "workspace"}`,
                    );
                }
                // ensureWorkspace always resolves a runtime (failures throw, caught by outer normalizeError)
                workspace = await this.host.ensureWorkspace(cwd);
            }
            const ctx: MethodCtx<unknown, boolean> = {
                id: req.id,
                workspace,
                cwd,
                server: this.host.server,
                params: req.params,
                connectionId,
            };
            const result = await reg.handler(ctx);
            return ok(req.id, result);
        } catch (e) {
            return normalizeError(req.id, e);
        }
    }
}
