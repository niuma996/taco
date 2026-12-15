/**
 * Handlers for the agent's `fs/read_text_file` / `fs/write_text_file`
 * requests, fenced to the workspace/associated roots. Serving the agent's
 * file access ourselves is what keeps an ACP subagent inside the same
 * read/write boundary every other runtime gets from its own sandbox.
 */

import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type {
    ReadTextFileRequest,
    ReadTextFileResponse,
    WriteTextFileRequest,
} from "@agentclientprotocol/sdk";
import { resolveWithinRootSet } from "../../../permissions/workspaceBoundary.ts";
import { isInsideAllowedRoots } from "../engines/types.ts";

/** Hard ceiling for a single fs/read_text_file call so an agent cannot OOM the sidecar. */
const MAX_ACP_READ_BYTES = 10 * 1024 * 1024;

function resolveInputPath(rawPath: string, cwd?: string): string {
    if (rawPath.trim() === "") {
        throw new Error("path must not be empty");
    }
    if (isAbsolute(rawPath)) return rawPath;
    if (cwd !== undefined && cwd.trim() !== "") return resolve(cwd, rawPath);
    throw new Error(`path must be absolute: ${rawPath}`);
}

/** Realpath an existing target and require it inside one of the granted roots. */
async function requireFencedReadPath(
    rawPath: string,
    allowedRoots: readonly string[],
    cwd?: string,
): Promise<string> {
    const absolutePath = resolveInputPath(rawPath, cwd);
    const candidate = await realpath(absolutePath).catch(() => undefined);
    if (candidate === undefined || !(await isInsideAllowedRoots(candidate, allowedRoots))) {
        throw new Error(`path is outside the allowed workspace roots: ${rawPath}`);
    }
    return candidate;
}

/**
 * Resolve a write target through its deepest existing ancestor, require it
 * inside one of the granted roots, and refuse symlinks (including dangling
 * symlinks) so a write can never follow a link outside the workspace.
 */
async function requireFencedWritePath(
    rawPath: string,
    allowedRoots: readonly string[],
    cwd?: string,
): Promise<string> {
    if (allowedRoots.length === 0) {
        throw new Error(`path is outside the allowed workspace roots: ${rawPath}`);
    }
    const absolutePath = resolveInputPath(rawPath, cwd);
    const linkInfo = await lstat(absolutePath).catch(() => undefined);
    if (linkInfo?.isSymbolicLink()) {
        throw new Error(`refusing to write through symlink: ${rawPath}`);
    }
    const [primary, ...associated] = allowedRoots;
    const boundary = await resolveWithinRootSet(primary, associated, absolutePath);
    if (!boundary.ok) {
        throw new Error(`path is outside the allowed workspace roots: ${rawPath}`);
    }
    return boundary.absolutePath;
}

export async function readFencedTextFile(
    params: ReadTextFileRequest,
    allowedRoots: readonly string[],
    cwd?: string,
): Promise<ReadTextFileResponse> {
    const target = await requireFencedReadPath(params.path, allowedRoots, cwd);
    const info = await stat(target);
    if (!info.isFile()) {
        throw new Error(`path is not a regular file: ${params.path}`);
    }
    if (info.size > MAX_ACP_READ_BYTES) {
        throw new Error(
            `file exceeds maximum readable size (${MAX_ACP_READ_BYTES} bytes): ${params.path}`,
        );
    }
    const content = await readFile(target, "utf-8");
    if (params.line === undefined && params.limit === undefined) return { content };
    const lines = content.split("\n");
    const start = Math.max((params.line ?? 1) - 1, 0);
    const sliced =
        params.limit === undefined || params.limit === null
            ? lines.slice(start)
            : lines.slice(start, start + params.limit);
    return { content: sliced.join("\n") };
}

export async function writeFencedTextFile(
    params: WriteTextFileRequest,
    allowedRoots: readonly string[],
    cwd?: string,
): Promise<void> {
    const target = await requireFencedWritePath(params.path, allowedRoots, cwd);
    await mkdir(dirname(target), { recursive: true });
    // O_NOFOLLOW closes the TOCTOU window between lstat and opening the file on POSIX.
    const flags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_TRUNC |
        (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await open(target, flags, 0o666);
    try {
        await handle.writeFile(params.content, "utf-8");
    } finally {
        await handle.close();
    }
}
