/**
 * Workspace association types — directories a workspace may reach beyond its root.
 * roots[0] = workspace cwd (shell cwd, relative paths resolve here, fs containment anchored here); roots[1..] = associated dirs (absolute-path access only, never cwd).
 * Storage keyed by scope granularity: conversation, peer, or channel; precedence workspace(conversation) > peer > channel.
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
    workspaceReportOpenedSchema,
} from "./schemas/workspace.js";

export type {
    WorkspaceAssociationEntry,
    WorkspaceAssociationEntryList,
    WorkspaceAssociationGrants,
    WorkspaceAssociationScope,
} from "./schemas/workspace.js";
export { WORKSPACE_ASSOCIATION_SCOPES } from "./schemas/workspace.js";
export {
    buildWorkspaceNameMap,
    type DisambiguateWorkspaceNamesOptions,
    disambiguateWorkspaceNames,
} from "./workspaceNames.js";

/**
 * Association scope: workspace (one cwd or one IM conversation im://channel/peer/chat), peer (conversations under one channel/peer dir), channel (all conversations on channel).
 * Union derived from WORKSPACE_ASSOCIATION_SCOPES so wire enum and type cannot drift.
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
 * `roots` is the bare path list; `entries` adds the per-directory grants.
 * `source` names the key that supplied them. The store keeps the entries on
 * disk; internal callers read `roots`, the wire results expose only `entries`.
 */
export interface WorkspaceAssociationResolution {
    readonly roots: readonly string[];
    readonly entries: WorkspaceAssociationEntryList;
    readonly source?: WorkspaceAssociationKey;
}

/** What a caller wants stored at one key — the full set, with grants. */
export interface WorkspaceAssociationWrite {
    readonly entries: WorkspaceAssociationEntryList;
}

/** `workspace.associations.get` params — read the set stored at one key. */
export type WorkspaceAssociationsGetParams = ParamsOf<typeof workspaceAssociationsGetSchema>;

/** `workspace.associations.get` result — the set stored at one key. */
export interface WorkspaceAssociationsGetResult {
    /** The stored set with per-directory grants. Empty when the key has no entry. */
    readonly entries: WorkspaceAssociationEntryList;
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
    readonly entries: WorkspaceAssociationEntryList;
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
    /** The effective set with its grants — the conversation's own entry, else the channel's. */
    readonly entries: WorkspaceAssociationEntryList;
    /** Which key supplied them. `undefined` when nothing is associated. */
    readonly source?: WorkspaceAssociationKey;
}

/** Preview lists planned deletions in removed; cleanup lists only completed deletions. */
export interface WorkspaceCleanupResult {
    removed: string[];
    skipped: { path: string; reason: string }[];
    failed: { path: string; error: string }[];
}

export type WorkspaceCleanupPreviewParams = ParamsOf<typeof workspaceCleanupPreviewSchema>;
export type WorkspaceCleanupParams = ParamsOf<typeof workspaceCleanupSchema>;

export type WorkspaceReportOpenedParams = ParamsOf<typeof workspaceReportOpenedSchema>;
export interface WorkspaceReportOpenedResult {
    /** Validated, normalized local workspace roots now tracked by the sidecar. */
    readonly roots: readonly string[];
}
