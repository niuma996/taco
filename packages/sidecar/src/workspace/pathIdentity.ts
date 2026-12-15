/** Filesystem access identities, distinct from public routing and persisted partition keys. */
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { BOT_CWD_PREFIX, IM_CWD_PREFIX } from "@taco-ai/protocol";

function isVirtualIdentity(value: string): boolean {
    return value.startsWith(IM_CWD_PREFIX) || value.startsWith(BOT_CWD_PREFIX);
}

/** Resolve existing ancestors while retaining a missing tail; virtual identities stay literal. */
export function workspaceAccessPath(path: string): string {
    if (isVirtualIdentity(path)) return path;
    const absolute = resolve(path);
    try {
        return realpathSync.native(absolute);
    } catch {
        const parent = dirname(absolute);
        return parent === absolute
            ? absolute
            : join(workspaceAccessPath(parent), relative(parent, absolute));
    }
}

/** Compare already canonicalized roots without repeating filesystem reads. */
export function containsWorkspacePath(root: string, path: string): boolean {
    if (isVirtualIdentity(root) || isVirtualIdentity(path)) return root === path;
    const rel = relative(root, path);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function workspacePathsOverlap(a: string, b: string): boolean {
    return containsWorkspacePath(a, b) || containsWorkspacePath(b, a);
}

/**
 * Find the root containing `target`, using real paths when they exist.
 *
 * Loaders may return either native separators or the forward-slash form used
 * by pi's execution environment. Resolving both sides here keeps provenance
 * independent of the client's platform and spelling.
 */
export function findContainingWorkspaceRoot(
    target: string,
    roots: readonly string[],
): string | undefined {
    const accessTarget = workspaceAccessPath(target);
    return roots.find((root) => containsWorkspacePath(workspaceAccessPath(root), accessTarget));
}
