/** Low-level bounded Git subprocess execution and repository probing primitives. */

import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { ErrorCodes, type GitRepositoryInfo } from "@taco-ai/protocol";
import { DomainError } from "../lib/domainError.ts";
import { HIDDEN_WINDOWS_SPAWN } from "../lib/hiddenWindowsSpawn.ts";
import { withWorktreeGitCommand } from "../workspace/worktreeLock.ts";
import { gitArguments, gitEnvironment } from "./gitProcess.ts";

const exec = promisify(execFile);
// Test runs relax these via env (tests/_helpers/testSetup.ts): on a loaded
// machine 5s/10s can abort otherwise-valid git calls and turn into flaky
// transport errors; production keeps the defaults.
const COMMAND_TIMEOUT_MS = Number(process.env.TACO_GIT_COMMAND_TIMEOUT_MS) || 5_000;
const REQUEST_TIMEOUT_MS = Number(process.env.TACO_GIT_REQUEST_TIMEOUT_MS) || 10_000;

export interface GitReadOptions {
    signal?: AbortSignal;
}

export function requestSignal(options?: GitReadOptions): AbortSignal {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
}

/** Domain errors preserve a useful message without exposing arbitrary subprocess output. */
export class GitServiceError extends DomainError {
    constructor(
        readonly reason: "invalid_path" | "command_failed",
        message: string,
    ) {
        super(
            reason === "invalid_path" ? ErrorCodes.InvalidParams : ErrorCodes.InvalidState,
            message,
            { reason },
        );
    }
}

export async function git(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const { stdout } = await withWorktreeGitCommand(() =>
        exec("git", gitArguments(cwd, args), {
            timeout: COMMAND_TIMEOUT_MS,
            signal,
            maxBuffer: 16 * 1024 * 1024,
            env: gitEnvironment(),
            encoding: "utf8",
            ...HIDDEN_WINDOWS_SPAWN,
        }),
    );
    return stdout;
}

export function outputLine(value: string): string {
    return value.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
}

export function unavailableGit(error: unknown): boolean {
    const e = error as { code?: unknown; stderr?: string };
    return (
        e.code === "ENOENT" ||
        /xcrun: error:.*(?:invalid active developer path|missing xcrun)|xcode-select: note: No developer tools were found/.test(
            e.stderr ?? "",
        )
    );
}

export async function checkedDirectory(cwd: string): Promise<string> {
    if (!isAbsolute(cwd))
        throw new GitServiceError(
            "invalid_path",
            "Git requires an absolute local workspace directory",
        );
    try {
        const path = await realpath(cwd);
        if (!(await stat(path)).isDirectory()) throw new Error("not directory");
        return path;
    } catch {
        throw new GitServiceError("invalid_path", "The workspace directory is unavailable");
    }
}

/** An invalid .git marker (or damaged bare layout) must not be reinitialized. */
async function hasGitMetadata(path: string): Promise<boolean> {
    async function exists(candidate: string): Promise<boolean> {
        try {
            await lstat(candidate);
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }
    for (let cursor = path; ; cursor = dirname(cursor)) {
        if (await exists(join(cursor, ".git"))) return true;
        if ((await exists(join(cursor, "objects"))) && (await exists(join(cursor, "refs"))))
            return true;
        if (dirname(cursor) === cursor) return false;
    }
}

export async function probe(
    cwd: string,
    signal: AbortSignal,
): Promise<GitRepositoryInfo | "missing" | "not_repository"> {
    const path = await checkedDirectory(cwd);
    let gitDir: string;
    try {
        gitDir = outputLine(await git(path, ["rev-parse", "--absolute-git-dir"], signal));
    } catch (error) {
        if (unavailableGit(error)) return "missing";
        if (
            /not a git repository/.test((error as { stderr?: string }).stderr ?? "") &&
            !(await hasGitMetadata(path))
        )
            return "not_repository";
        throw new GitServiceError("command_failed", "Git could not inspect this directory");
    }
    try {
        const [commonDir, bare] = await Promise.all([
            git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal),
            git(path, ["rev-parse", "--is-bare-repository"], signal),
        ]);
        const isBare = bare.trim() === "true";
        const checkoutRoot = isBare
            ? null
            : outputLine(await git(path, ["rev-parse", "--show-toplevel"], signal));
        // A valid repository can have an unborn branch or detached HEAD.
        const [head, branch] = await Promise.all([
            git(path, ["rev-parse", "--verify", "--quiet", "HEAD"], signal).catch((error) => {
                if ((error as { code?: number }).code === 1) return "";
                throw error;
            }),
            git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal).catch((error) => {
                if ((error as { code?: number }).code === 1) return "";
                throw error;
            }),
        ]);
        return {
            checkoutRoot,
            gitDir: await realpath(gitDir),
            commonDir: await realpath(outputLine(commonDir)),
            isBare,
            headOid: head.trim() || null,
            branch: branch.trimEnd() || null,
        };
    } catch {
        throw new GitServiceError("command_failed", "Git repository metadata could not be read");
    }
}
