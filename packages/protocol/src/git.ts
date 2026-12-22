/** Git repository facts and worktree inventory; paths retain filesystem spelling. */

import type { SessionId, WorkspaceId } from "./frames.js";
import type { ParamsOf } from "./rpcContract/types.js";
import type {
    gitInitSchema,
    gitInspectSchema,
    worktreeCleanupSchema,
    worktreeCreateSchema,
    worktreeListSchema,
    worktreeRemoveSchema,
} from "./schemas/git.js";

export type GitInspectParams = ParamsOf<typeof gitInspectSchema>;
export type GitInitParams = ParamsOf<typeof gitInitSchema>;
export type WorktreeListParams = ParamsOf<typeof worktreeListSchema>;
export type WorktreeCreateParams = ParamsOf<typeof worktreeCreateSchema>;
export type WorktreeRemoveParams = ParamsOf<typeof worktreeRemoveSchema>;
export type WorktreeCleanupParams = ParamsOf<typeof worktreeCleanupSchema>;

export interface GitRepositoryInfo {
    checkoutRoot: string | null;
    gitDir: string;
    commonDir: string;
    isBare: boolean;
    headOid: string | null;
    branch: string | null;
}

export interface GitFileChange {
    /** Relative to the requested workspace, with forward-slash separators. */
    path: string;
    originalPath?: string;
    indexStatus: string;
    worktreeStatus: string;
    kind: "added" | "modified" | "deleted" | "renamed" | "conflict";
    /** Lines relative to HEAD; absent for binary files, conflicts, or when stats were not requested. */
    additions?: number;
    deletions?: number;
}

export type GitUnavailable = { status: "missing" | "not_repository" };
export type GitInspectResult =
    | GitUnavailable
    | {
          status: "repository";
          repository: GitRepositoryInfo;
          changes: GitFileChange[];
          /** Requested line counts could not be produced for every file. */
          statsUnavailable?: boolean;
      };

export interface GitWorktreeInfo {
    path: string;
    headOid: string | null;
    branch: string | null;
    detached: boolean;
    bare: boolean;
    locked: boolean;
    lockReason?: string;
    prunable: boolean;
    pruneReason?: string;
    managed?: boolean;
    orphaned?: boolean;
    /** Taco still verifies this checkout's ownership record although the directory is gone. */
    stale?: boolean;
}
export type WorktreeListResult =
    | GitUnavailable
    | {
          status: "repository";
          repository: GitRepositoryInfo;
          /** Verified main checkout; checkoutRoot describes the requested checkout. */
          projectRoot?: string;
          worktrees: GitWorktreeInfo[];
      };

export type WorktreeBase = NonNullable<WorktreeCreateParams["base"]>;

/** A local main session transferred its task to a managed checkout. */
export interface WorktreeHandoffParams {
    sourceWorkspace: WorkspaceId;
    sourceSessionId: SessionId;
    workspace: WorkspaceId;
    sessionId: SessionId;
    path: string;
    branch: string;
}

/** Process-level invalidation after worktree creation or removal. */
export interface WorktreeChangedParams {
    projectRoot: string;
    path: string;
    kind: "created" | "removed";
}

export interface WorktreeCreateResult {
    path: string;
    branch: string;
    headOid: string | null;
    managed: true;
}

export interface WorktreeRemoveResult {
    path: string;
    branch: string | null;
    removed: true;
}

export interface WorktreeCleanupResult {
    removed: WorktreeRemoveResult[];
    skipped: { path: string; reason: string }[];
    failed: { path: string; error: string }[];
}
