/** Local Git metadata and inventory are available independently of agent plugins. */
import { isAbsolute } from "node:path";
import { ErrorCodes } from "@taco-ai/protocol";
import { initializeGit, inspectGit, listGitWorktrees } from "../../git/gitService.ts";
import { RpcHandlerError, registerMethod, registerServiceMethod } from "../methodRegistry.ts";

const worktreesGuard = {
    command: true,
    serviceErrorCode: ErrorCodes.InvalidState,
    serviceLabel: "此服务不支持工作树管理。",
} as const;

function assertLocalWorkspace(workspace: string): string {
    if (!isAbsolute(workspace)) {
        throw new RpcHandlerError(
            ErrorCodes.InvalidParams,
            "Git requires an absolute local workspace directory",
        );
    }
    return workspace;
}

export function registerGitHandlers(): void {
    registerMethod("gitInspect", false, ({ params }) =>
        inspectGit(assertLocalWorkspace(params.workspace), {
            includeStats: params.includeStats === true,
        }),
    );
    registerMethod(
        "gitInit",
        false,
        ({ params }) => initializeGit(assertLocalWorkspace(params.workspace)),
        { command: true },
    );
    registerMethod("worktreeList", false, ({ params, server }) => {
        const cwd = assertLocalWorkspace(params.workspace);
        return server.worktrees ? server.worktrees.list(cwd) : listGitWorktrees(cwd);
    });
    registerServiceMethod(
        "worktreeCreate",
        "worktrees",
        ({ params, service }) =>
            service.create(assertLocalWorkspace(params.workspace), params.name, params.base),
        worktreesGuard,
    );
    registerServiceMethod(
        "worktreeRemove",
        "worktrees",
        ({ params, service }) =>
            service.remove(
                assertLocalWorkspace(params.workspace),
                params.path,
                params.forgetMissing,
            ),
        worktreesGuard,
    );
    registerServiceMethod(
        "worktreeCleanup",
        "worktrees",
        ({ params, service }) => service.cleanup(assertLocalWorkspace(params.workspace), params),
        worktreesGuard,
    );
}
