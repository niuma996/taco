/**
 * RPC contract rows — workspace.* — workspace lifecycle and associated directories.
 *
 * Each method is declared once as a row (wire name, scope, params/result
 * types, schema); `rpcContract/index.ts` derives the `RPC` / `rpcContract` /
 * `rpcSchemas` tables from those rows.
 */

import type { WorkspaceId } from "../frames.js";
import {
    workspaceAssociationsGetSchema,
    workspaceAssociationsResolveSchema,
    workspaceAssociationsSetSchema,
    workspaceCleanupPreviewSchema,
    workspaceCleanupSchema,
    workspaceDisposeSchema,
    workspaceEnsureSchema,
    workspaceListSchema,
    workspaceReportOpenedSchema,
} from "../schemas/workspace.js";
import type {
    WorkspaceAssociationsGetResult,
    WorkspaceAssociationsResolveResult,
    WorkspaceAssociationsSetResult,
    WorkspaceCleanupResult,
    WorkspaceReportOpenedResult,
} from "../workspace.js";
import { domainContract, domainMethods, domainSchemas, row } from "./types.js";

/** `workspace.list` result — the known workspace keys. */
export type WorkspaceListResult = WorkspaceId[];

/** `workspace.ensure` result — echoes the ensured workspace key. */
export interface WorkspaceEnsureResult {
    cwd: WorkspaceId;
}

/** `workspace.dispose` result — nothing; the workspace is gone. */
export type WorkspaceDisposeResult = null;

const workspaceRows = {
    workspaceList: row<WorkspaceListResult>()("workspace.list", "process", workspaceListSchema),
    workspaceEnsure: row<WorkspaceEnsureResult>()(
        "workspace.ensure",
        "workspace",
        workspaceEnsureSchema,
        "cwd",
    ),
    workspaceDispose: row<WorkspaceDisposeResult>()(
        "workspace.dispose",
        "workspace",
        workspaceDisposeSchema,
        "cwd",
    ),
    workspaceCleanupPreview: row<WorkspaceCleanupResult>()(
        "workspace.cleanupPreview",
        "workspace",
        workspaceCleanupPreviewSchema,
        "cwd",
    ),
    workspaceCleanup: row<WorkspaceCleanupResult>()(
        "workspace.cleanup",
        "workspace",
        workspaceCleanupSchema,
        "cwd",
    ),
    workspaceAssociationsGet: row<WorkspaceAssociationsGetResult>()(
        "workspace.associations.get",
        "process",
        workspaceAssociationsGetSchema,
    ),
    workspaceAssociationsSet: row<WorkspaceAssociationsSetResult>()(
        "workspace.associations.set",
        "process",
        workspaceAssociationsSetSchema,
    ),
    workspaceAssociationsResolve: row<WorkspaceAssociationsResolveResult>()(
        "workspace.associations.resolve",
        "workspace",
        workspaceAssociationsResolveSchema,
    ),
    workspaceReportOpened: row<WorkspaceReportOpenedResult>()(
        "workspace.reportOpened",
        "process",
        workspaceReportOpenedSchema,
    ),
};

export const workspaceMethods = domainMethods(workspaceRows);
export const workspaceContract = domainContract(workspaceRows);
export const workspaceSchemas = domainSchemas(workspaceRows);
