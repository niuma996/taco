/**
 * pathTarget — resolves tool `path` via env.absolutePath and stats target into directory / single file / missing.
 * Callers passing result to spawn cwd or walker must distinguish (file as cwd → bare spawn ENOTDIR; missing cwd → ENOENT or silent zero matches). Uses fs.stat (follows symlinks) over env.fileInfo (lstat-like, misclassifies symlink-to-file).
 */

import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

export type PathTarget =
    | { readonly kind: "directory"; readonly root: string }
    | { readonly kind: "file"; readonly root: string; readonly name: string };

/**
 * Stat `absolutePath` and classify it. Throws an actionable error for paths
 * that do not exist (ENOENT), cannot be accessed (EACCES, ELOOP, ...), or are
 * neither a regular file nor a directory (FIFO, socket, device).
 */
export async function statPathTarget(absolutePath: string): Promise<PathTarget> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
        info = await stat(absolutePath);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new Error(`path does not exist: ${absolutePath}`);
        throw new Error(`cannot access ${absolutePath}: ${code ?? String(error)}`);
    }
    if (info.isFile()) {
        return { kind: "file", root: dirname(absolutePath), name: basename(absolutePath) };
    }
    if (info.isDirectory()) return { kind: "directory", root: absolutePath };
    throw new Error(`path is not a regular file or directory: ${absolutePath}`);
}
