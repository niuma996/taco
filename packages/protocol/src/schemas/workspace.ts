/**
 * workspace.* RPC param schemas — typebox validators consumed by
 * `registerMethod` in `packages/sidecar/src/server/handlers/workspace.ts`.
 *
 * `workspace.list` takes no arguments, and the client sends the call without
 * a `params` field — its schema accepts only `undefined`.
 */

import { type Static, Type } from "typebox";
import { workspaceIdSchema } from "./fields.js";

/** A call with no arguments travels without a `params` field. */
export const noParamsSchema = Type.Undefined();

/** @alias */
export const workspaceListSchema = noParamsSchema;

export const workspaceEnsureSchema = Type.Object({
    cwd: workspaceIdSchema,
});

export const workspaceCleanupPreviewSchema = Type.Object({ cwd: workspaceIdSchema });
export const workspaceCleanupSchema = Type.Object({ cwd: workspaceIdSchema });

export const workspaceDisposeSchema = Type.Object({
    cwd: workspaceIdSchema,
});

/**
 * Every level an association set can be stored at.
 *
 * The wire enum and the server's handler both read this array, so a scope
 * the schema accepts can never be one the handler rejects.
 */
export const WORKSPACE_ASSOCIATION_SCOPES = ["workspace", "peer", "channel"] as const;

/** Which level an association set can be stored at. */
export type WorkspaceAssociationScope = (typeof WORKSPACE_ASSOCIATION_SCOPES)[number];

/**
 * Association key — the storage scope and the id within it.
 *
 * `scope` is a closed enum so a typo becomes `invalid_params` rather than a
 * silently unreachable entry.
 */
const workspaceAssociationKeySchema = Type.Object({
    // The runtime schema is the enum built from the array; the static type is
    // pinned because TypeBox cannot infer a union from a mapped array.
    scope: Type.Readonly(
        Type.Unsafe<WorkspaceAssociationScope>(
            Type.Union(WORKSPACE_ASSOCIATION_SCOPES.map((s) => Type.Literal(s))),
        ),
    ),
    id: Type.Readonly(Type.String({ minLength: 1 })),
});

/**
 * Per-directory configuration grants.
 *
 * Absent or false = not granted. An association with no grants is the
 * default: the directory widens the command scope and nothing else.
 */
export const workspaceAssociationGrantsSchema = Type.Object({
    agents: Type.Optional(Type.Boolean()),
    skills: Type.Optional(Type.Boolean()),
});

export type WorkspaceAssociationGrants = Static<typeof workspaceAssociationGrantsSchema>;

/** One associated directory plus what the user let this workspace take from it. */
export const workspaceAssociationEntrySchema = Type.Object({
    path: Type.Readonly(Type.String({ minLength: 1 })),
    grants: Type.Optional(Type.Readonly(workspaceAssociationGrantsSchema)),
});

export type WorkspaceAssociationEntry = Static<typeof workspaceAssociationEntrySchema>;

/** A readonly list of entries — the shape the set params and results carry. */
export type WorkspaceAssociationEntryList = readonly WorkspaceAssociationEntry[];

export const workspaceAssociationsGetSchema = Type.Object({
    key: Type.Readonly(workspaceAssociationKeySchema),
});

/**
 * `workspace.associations.set` — replace the set stored at one key.
 *
 * The whole set is replaced, not merged: the client sends the full entry
 * list (paths plus per-directory grants) it wants stored.
 */
export const workspaceAssociationsSetSchema = Type.Object({
    key: Type.Readonly(workspaceAssociationKeySchema),
    entries: Type.Readonly(
        Type.Unsafe<WorkspaceAssociationEntryList>(Type.Array(workspaceAssociationEntrySchema)),
    ),
});

export const workspaceAssociationsResolveSchema = Type.Object({
    workspace: Type.Readonly(workspaceIdSchema),
});

/**
 * `workspace.reportOpened` — client reports the local workspace directories it
 * currently has open so the sidecar maintains its own workspace inventory
 * without reading client-private files such as `desktop.json`.
 */
export const workspaceReportOpenedSchema = Type.Object({
    roots: Type.Unsafe<readonly string[]>(
        Type.Array(Type.String({ minLength: 1 }), { maxItems: 200 }),
    ),
});
