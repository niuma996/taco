/** Bounded, asynchronous Git discovery. Git facts never establish Taco resource ownership. */

import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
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

type GitLineCounts = { additions: number; deletions: number };

const MAX_UNTRACKED_STATS_BYTES = 1_000_000;

/**
 * Per-request ceiling for untracked stats. Without it a single large untracked
 * tree turns every poll into an unbounded read; files beyond the remaining
 * budget keep their fields absent, which the tree already renders as "no stats".
 */
const MAX_UNTRACKED_STATS_TOTAL_BYTES = 4_000_000;

const UNTRACKED_STATS_CONCURRENCY = 4;

function parseNumstat(output: string) {
    const records = output.split("\0");
    const entries: {
        path: string;
        originalPath?: string;
        additions: number;
        deletions: number;
    }[] = [];
    for (let index = 0; index < records.length; index++) {
        const record = records[index];
        if (!record) continue;
        const firstTab = record.indexOf("\t");
        const secondTab = firstTab === -1 ? -1 : record.indexOf("\t", firstTab + 1);
        if (firstTab === -1 || secondTab === -1) continue;
        const pathField = record.slice(secondTab + 1);
        let path = pathField;
        let originalPath: string | undefined;
        if (pathField === "") {
            originalPath = records[++index];
            path = records[++index];
        }
        if (!path) continue;
        const additions = Number(record.slice(0, firstTab));
        const deletions = Number(record.slice(firstTab + 1, secondTab));
        if (
            !Number.isSafeInteger(additions) ||
            !Number.isSafeInteger(deletions) ||
            additions < 0 ||
            deletions < 0
        )
            continue;
        entries.push({ path, ...(originalPath ? { originalPath } : {}), additions, deletions });
    }
    return entries;
}

async function diffLineCounts(
    checkoutRoot: string,
    checkoutDir: string,
    headOid: string,
    signal: AbortSignal,
): Promise<{ counts: Map<string, GitLineCounts>; unavailable: boolean }> {
    const counts = new Map<string, GitLineCounts>();
    const scope = relative(checkoutRoot, checkoutDir);
    const pathspec =
        scope && scope !== ".." && !scope.startsWith(`..${sep}`) && !isAbsolute(scope)
            ? ["--", scope]
            : [];
    let output: string;
    try {
        output = await git(checkoutRoot, ["diff", "--numstat", "-z", headOid, ...pathspec], signal);
    } catch {
        return { counts, unavailable: true };
    }
    for (const entry of parseNumstat(output)) {
        const rel =
            localPath(checkoutRoot, checkoutDir, entry.path) ??
            (entry.originalPath
                ? localPath(checkoutRoot, checkoutDir, entry.originalPath)
                : undefined);
        if (!rel) continue;
        const previous = counts.get(rel);
        counts.set(rel, {
            additions: (previous?.additions ?? 0) + entry.additions,
            deletions: (previous?.deletions ?? 0) + entry.deletions,
        });
    }
    return { counts, unavailable: false };
}

async function untrackedLineCount(
    path: string,
    signal: AbortSignal,
    claimBudget: (bytes: number) => boolean,
): Promise<GitLineCounts | undefined> {
    if (signal.aborted) return undefined;
    try {
        const info = await lstat(path);
        if (!info.isFile()) return undefined;
        if (info.size === 0) return { additions: 0, deletions: 0 };
        if (info.size > MAX_UNTRACKED_STATS_BYTES || !claimBudget(info.size)) return undefined;
        const handle = await open(path, "r");
        try {
            const data = Buffer.allocUnsafe(info.size);
            const { bytesRead } = await handle.read(data, 0, info.size, 0);
            if (signal.aborted) return undefined;
            const content = data.subarray(0, bytesRead);
            if (content.includes(0)) return undefined;
            let additions = 0;
            for (const byte of content) if (byte === 0x0a) additions++;
            if (content.length > 0 && content[content.length - 1] !== 0x0a) additions++;
            return { additions, deletions: 0 };
        } finally {
            await handle.close();
        }
    } catch {
        return undefined;
    }
}

/** Returns true when any line count had to be dropped, so the caller can say so. */
async function attachLineCounts(
    changes: GitFileChange[],
    checkoutRoot: string,
    checkoutDir: string,
    headOid: string | null,
    signal: AbortSignal,
): Promise<boolean> {
    const { counts: tracked, unavailable } = headOid
        ? await diffLineCounts(checkoutRoot, checkoutDir, headOid, signal)
        : { counts: new Map<string, GitLineCounts>(), unavailable: false };
    const untracked: GitFileChange[] = [];
    for (const change of changes) {
        if (change.kind === "conflict") continue;
        // Before the first commit every change is measured from the empty tree;
        // reading the working file avoids summing staged and unstaged diffs,
        // which would count a line edited after staging as both add and delete.
        if (headOid === null || (change.indexStatus === "?" && change.worktreeStatus === "?")) {
            untracked.push(change);
            continue;
        }
        const counts = tracked.get(change.path);
        if (!counts || (counts.additions === 0 && counts.deletions === 0)) continue;
        change.additions = counts.additions;
        change.deletions = counts.deletions;
    }
    let budget = MAX_UNTRACKED_STATS_TOTAL_BYTES;
    let truncated = false;
    const claimBudget = (bytes: number) => {
        if (bytes > budget) {
            truncated = true;
            return false;
        }
        budget -= bytes;
        return true;
    };
    let cursor = 0;
    const worker = async () => {
        while (cursor < untracked.length) {
            if (signal.aborted) return;
            const change = untracked[cursor++];
            const counts = await untrackedLineCount(
                join(checkoutDir, change.path),
                signal,
                claimBudget,
            );
            if (counts && (counts.additions > 0 || counts.deletions > 0)) {
                change.additions = counts.additions;
                change.deletions = counts.deletions;
            }
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(UNTRACKED_STATS_CONCURRENCY, untracked.length) }, worker),
    );
    return unavailable || truncated;
}

export interface InspectGitOptions extends GitReadOptions {
    includeStats?: boolean;
}

export async function inspectGit(
    cwd: string,
    options?: InspectGitOptions,
): Promise<GitInspectResult> {
    return inspectWithSignal(cwd, requestSignal(options), options?.includeStats === true);
}

async function inspectWithSignal(
    cwd: string,
    signal: AbortSignal,
    includeStats: boolean,
): Promise<GitInspectResult> {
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
        const realCwd = await realpath(cwd);
        const changes = changesFromPorcelain(output, repository.checkoutRoot, realCwd);
        const statsUnavailable =
            includeStats &&
            (await attachLineCounts(
                changes,
                repository.checkoutRoot,
                realCwd,
                repository.headOid,
                signal,
            ));
        return {
            status: "repository",
            repository,
            changes,
            ...(statsUnavailable ? { statsUnavailable: true } : {}),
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
        return typeof current === "string"
            ? { status: current }
            : inspectWithSignal(cwd, signal, false);
    try {
        await git(await checkedDirectory(cwd), ["init"], signal);
    } catch (error) {
        if (unavailableGit(error)) return { status: "missing" };
        throw new GitServiceError("command_failed", "Git repository initialization failed");
    }
    return inspectWithSignal(cwd, signal, false);
}
