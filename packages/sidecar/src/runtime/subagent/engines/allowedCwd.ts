import { realpath } from "node:fs/promises";
import { containsWorkspacePath } from "../../../workspace/pathIdentity.ts";

/**
 * Whether an already canonicalized directory is one of the granted roots or
 * lives inside one. A root that no longer resolves is skipped, so a deleted
 * association can never widen the answer.
 */
export async function isInsideAllowedRoots(
    candidate: string,
    roots: readonly string[],
): Promise<boolean> {
    const realRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)));
    return realRoots.some((root) => root !== undefined && containsWorkspacePath(root, candidate));
}
