/**
 * Workspace association types — the directories a workspace may reach beyond
 * its own root.
 *
 * A workspace's tool permissions are rooted at a set of directories:
 *
 *   roots[0]  the workspace's own root (its cwd) — relative paths resolve here
 *   roots[1..] associated directories — absolute-path access only
 *
 * The distinction matters because `executionCwd` is the cwd: shell runs
 * there, relative paths resolve against it, and the fs tools' containment
 * check anchors there. An associated directory is a peer of that root for
 * permission purposes, but never a cwd — a relative path still means
 * "relative to the workspace root".
 *
 * Storage is keyed by *scope* rather than by workspace alone, because the
 * admin picks the granularity: a whole IM channel, one peer directory inside
 * it, or one conversation. The effective precedence is workspace
 * (conversation), then peer, then channel.
 */

import type { ParamsOf } from "./rpcContract/types.js";
import type {
    WorkspaceAssociationEntryList,
    WorkspaceAssociationScope,
    workspaceAssociationsGetSchema,
    workspaceAssociationsResolveSchema,
    workspaceAssociationsSetSchema,
    workspaceCleanupPreviewSchema,
    workspaceCleanupSchema,
} from "./schemas/workspace.js";

export type {
    WorkspaceAssociationEntry,
    WorkspaceAssociationEntryList,
    WorkspaceAssociationGrants,
    WorkspaceAssociationScope,
} from "./schemas/workspace.js";
export { WORKSPACE_ASSOCIATION_SCOPES } from "./schemas/workspace.js";

/**
 * Which level an association set is stored at.
 *
 * - `workspace` — one workspace: a filesystem cwd, or one IM conversation
 *   (`im://<channelId>/<peerId>/<chatId>`).
 * - `peer` — every conversation under one channel/peer directory.
 * - `channel` — every conversation on one IM channel.
 *
 * The union is derived from `WORKSPACE_ASSOCIATION_SCOPES` so the wire enum
 * and this type cannot drift.
 */

/** Stable storage id for a channel/peer directory. */
export function makeImPeerAssociationId(channelId: string, peerId: string): string {
    return `${encodeURIComponent(channelId)}/${encodeURIComponent(peerId)}`;
}

/**
 * The key an association set is stored under.
 *
 * `workspace` scope uses the workspace id itself; `channel` scope uses the
 * channel id. The two live in separate namespaces, so a channel id that
 * happens to look like a path cannot collide with a workspace entry.
 */
export interface WorkspaceAssociationKey {
    readonly scope: WorkspaceAssociationScope;
    readonly id: string;
}

/**
 * The effective association set of one key or workspace.
 *
 * `roots` and `entries` describe the same directories: `roots` is the bare
 * path list every client understands, `entries` adds the per-directory
 * grants. `source` names the key that supplied them.
 */
export interface WorkspaceAssociationResolution {
    readonly roots: readonly string[];
    readonly entries: WorkspaceAssociationEntryList;
    readonly source?: WorkspaceAssociationKey;
}

/**
 * What a caller wants stored at one key.
 *
 * `entries` is the current form and carries the grants. `roots` is the
 * legacy form: a client that does not know about grants replaces the path
 * set and must not silently strip the grants of the paths it keeps.
 */
export interface WorkspaceAssociationWrite {
    readonly entries?: WorkspaceAssociationEntryList;
    readonly roots?: readonly string[];
}

/** `workspace.associations.get` params — read the set stored at one key. */
export type WorkspaceAssociationsGetParams = ParamsOf<typeof workspaceAssociationsGetSchema>;

/** `workspace.associations.get` result — the set stored at one key. */
export interface WorkspaceAssociationsGetResult {
    /** Absolute directory paths. Empty when the key has no entry. */
    readonly roots: readonly string[];
    /**
     * The same set with its per-directory grants.
     *
     * `roots` is kept so a client older than the grants still reads a usable
     * list — the field is a superset, not a replacement.
     */
    readonly entries?: WorkspaceAssociationEntryList;
}

/**
 * `workspace.associations.set` params — replace the set stored at one key.
 *
 * The whole set is replaced, not merged: the client sends the full list it
 * wants. A partial update would need a read-modify-write round trip whose
 * result could be stale by the time it lands.
 */
export type WorkspaceAssociationsSetParams = ParamsOf<typeof workspaceAssociationsSetSchema>;

/** `workspace.associations.set` result — the set as stored. */
export interface WorkspaceAssociationsSetResult {
    readonly roots: readonly string[];
    readonly entries?: WorkspaceAssociationEntryList;
}

/**
 * `workspace.associations.resolve` params — the effective set for a workspace.
 *
 * Distinct from `workspace.associations.get`: this applies the fallback rule
 * (a conversation's own entry wins over its channel's) so the client does not
 * have to reimplement it.
 */
export type WorkspaceAssociationsResolveParams = ParamsOf<
    typeof workspaceAssociationsResolveSchema
>;

/** `workspace.associations.resolve` result. */
export interface WorkspaceAssociationsResolveResult {
    /** The effective roots — the conversation's own entry, else the channel's. */
    readonly roots: readonly string[];
    /** Which key supplied them. `undefined` when nothing is associated. */
    readonly source?: WorkspaceAssociationKey;
    /** The effective set with its grants, from the same key as `roots`. */
    readonly entries?: WorkspaceAssociationEntryList;
}

/** Preview lists planned deletions in removed; cleanup lists only completed deletions. */
export interface WorkspaceCleanupResult {
    removed: string[];
    skipped: { path: string; reason: string }[];
    failed: { path: string; error: string }[];
}

export type WorkspaceCleanupPreviewParams = ParamsOf<typeof workspaceCleanupPreviewSchema>;
export type WorkspaceCleanupParams = ParamsOf<typeof workspaceCleanupSchema>;
