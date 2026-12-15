/** Bounded, asynchronous Git discovery. Git facts never establish Taco resource ownership. */

import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { GitFileChange, GitInspectResult } from "@taco-ai/protocol";
import {
    checkedDirectory,
    type GitReadOptions,
    GitServiceError,
    git,
    probe,
    requestSignal,
    unavailableGit,
} from "./gitCore.ts";

export { GitServiceError } from "./gitCore.ts";
export {
    createGitWorktree,
    listGitWorktrees,
    listManagedGitWorktrees,
    readWorktreeInventory,
    removeGitWorktree,
    resolveGitProjectRoot,
} from "./gitWorktreeService.ts";

function localPath(checkoutRoot: string, cwd: string, path: string): string | undefined {
    const rel = relative(cwd, resolve(checkoutRoot, path));
    return rel &&
        rel !== ".." &&
        !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
        !isAbsolute(rel)
        ? process.platform === "win32"
            ? rel.replaceAll("\\", "/")
            : rel
        : undefined;
}

/** porcelain -z keeps spaces, tabs, newlines and non-ASCII names literal. */
function changesFromPorcelain(output: string, checkoutRoot: string, cwd: string): GitFileChange[] {
    const records = output.split("\0");
    const changes: GitFileChange[] = [];
    for (let index = 0; index < records.length; index++) {
        const record = records[index];
        if (!record) continue;
        const x = record[0],
            y = record[1];
        const renamed = x === "R" || y === "R" || x === "C" || y === "C";
        const original = renamed ? records[++index] : undefined;
        const path = localPath(checkoutRoot, cwd, record.slice(3));
        // Renames may cross the selected subtree boundary.
        const originalPath =
            original === undefined ? undefined : localPath(checkoutRoot, cwd, original);
        if (!path) {
            if (originalPath)
                changes.push({
                    path: originalPath,
                    indexStatus: x,
                    worktreeStatus: y,
                    kind: "deleted",
                });
            continue;
        }
        const conflict =
            x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
        const kind = conflict
            ? "conflict"
            : x === "D" || y === "D"
              ? "deleted"
              : renamed
                ? "renamed"
                : x === "?" || x === "A" || y === "A"
                  ? "added"
                  : "modified";
        changes.push({
            path,
            ...(originalPath ? { originalPath } : {}),
            indexStatus: x,
            worktreeStatus: y,
            kind,
        });
    }
    return changes;
}

export async function inspectGit(cwd: string, options?: GitReadOptions): Promise<GitInspectResult> {
    return inspectWithSignal(cwd, requestSignal(options));
}

async function inspectWithSignal(cwd: string, signal: AbortSignal): Promise<GitInspectResult> {
    const repository = await probe(cwd, signal);
    if (typeof repository === "string") return { status: repository };
    if (repository.isBare || !repository.checkoutRoot)
        return { status: "repository", repository, changes: [] };
    try {
        const output = await git(
            repository.checkoutRoot,
            ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
            signal,
        );
        return {
            status: "repository",
            repository,
            changes: changesFromPorcelain(output, repository.checkoutRoot, await realpath(cwd)),
        };
    } catch {
        throw new GitServiceError("command_failed", "Git could not read working tree changes");
    }
}

export async function initializeGit(
    cwd: string,
    options?: GitReadOptions,
): Promise<GitInspectResult> {
    const signal = requestSignal(options);
    const current = await probe(cwd, signal);
    if (current !== "not_repository")
        return typeof current === "string" ? { status: current } : inspectWithSignal(cwd, signal);
    try {
        await git(await checkedDirectory(cwd), ["init"], signal);
    } catch (error) {
        if (unavailableGit(error)) return { status: "missing" };
        throw new GitServiceError("command_failed", "Git repository initialization failed");
    }
    return inspectWithSignal(cwd, signal);
}
