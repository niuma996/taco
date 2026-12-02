/**
 * workspace.* handler — workspace lifecycle (list / ensure / dispose) plus
 * the directory-association admin surface.
 *
 * The association methods are process-level (`ensureWorkspace: false`): a
 * key names a workspace OR a channel, and a channel is not a routing key.
 * `resolve` takes a workspace and is routed by it.
 */

import type { WorkspaceAssociationKey } from "@taco-ai/protocol";
import { asWorkspaceId, WORKSPACE_ASSOCIATION_SCOPES } from "@taco-ai/protocol";
import { AssociationValidationError } from "../../workspace/associationStore.ts";
import { RpcHandlerError, registerMethod } from "../methodRegistry.ts";

/**
 * Validate the key shape.
 *
 * The typebox schema already checked the wire shape, but the handler's
 * params type is an assertion about untrusted input — `methodRegistry.ts`
 * says so explicitly — so the check repeats here.
 *
 * The accepted scopes come from the protocol's own list, so the handler
 * cannot refuse a scope the schema accepts.
 */
function requireKey(
    params: { key?: WorkspaceAssociationKey } | undefined,
): WorkspaceAssociationKey {
    const key = params?.key;
    if (!key || typeof key !== "object") {
        throw new RpcHandlerError("invalid_params", "key is required");
    }
    if (!WORKSPACE_ASSOCIATION_SCOPES.includes(key.scope)) {
        throw new RpcHandlerError("invalid_params", `unknown key scope: ${String(key.scope)}`);
    }
    if (typeof key.id !== "string" || key.id.length === 0) {
        throw new RpcHandlerError("invalid_params", "key.id is required");
    }
    return key;
}

/**
 * Turn a validation failure into a coded `invalid_params` response.
 *
 * Without this, `normalizeError` would flatten it to `internal` and the
 * desktop would lose the reason the grant was refused — which is the one
 * thing the user needs to see (it names the offending path and the rule).
 */
function mapValidationError(e: unknown): never {
    if (e instanceof AssociationValidationError) {
        throw new RpcHandlerError("invalid_params", e.message);
    }
    throw e;
}

export function registerWorkspaceHandlers(): void {
    registerMethod("workspaceList", false, async ({ server }) => {
        return [...server.workspaceIds()];
    });

    registerMethod(
        "workspaceEnsure",
        false,
        async ({ cwd, server }) => {
            await server.ensureWorkspace(cwd);
            return { cwd };
        },
        { command: true },
    );

    registerMethod(
        "workspaceDispose",
        false,
        async ({ cwd, server }) => {
            await server.disposeWorkspace(cwd);
            return null;
        },
        { command: true },
    );

    registerMethod(
        "workspaceCleanupPreview",
        false,
        async ({ cwd, server }) => server.cleanupWorkspace(cwd, true),
        { command: false },
    );
    registerMethod(
        "workspaceCleanup",
        false,
        async ({ cwd, server }) => server.cleanupWorkspace(cwd, false),
        { command: true },
    );

    registerMethod("workspaceAssociationsGet", false, async ({ server, params }) => {
        const key = requireKey(params);
        const stored = server.associations.get(key);
        return { roots: stored.roots, entries: stored.entries };
    });

    registerMethod("workspaceAssociationsSet", false, async ({ server, params }) => {
        const key = requireKey(params);
        const entries = params?.entries;
        const roots = params?.roots;
        if (entries === undefined && roots === undefined) {
            throw new RpcHandlerError("invalid_params", "roots or entries is required");
        }
        try {
            const stored = await server.associations.set(key, { entries, roots });
            return { roots: stored.roots, entries: stored.entries };
        } catch (e) {
            mapValidationError(e);
        }
    });

    registerMethod("workspaceAssociationsResolve", false, async ({ server, params }) => {
        const workspace = params?.workspace;
        if (typeof workspace !== "string" || workspace.length === 0) {
            throw new RpcHandlerError("invalid_params", "workspace is required");
        }
        const resolved = server.associations.resolve(asWorkspaceId(workspace));
        return resolved.source
            ? { roots: resolved.roots, entries: resolved.entries, source: resolved.source }
            : { roots: resolved.roots, entries: resolved.entries };
    });
}
