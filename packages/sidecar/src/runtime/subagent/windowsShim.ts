/**
 * Helpers for locating Windows `.cmd` wrappers and unwrapping them so Node
 * can launch the underlying executable or script directly without a shell.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Resolve a Windows cmd-shim to the program it launches. Node refuses to
 * spawn a `.cmd` without a shell (CVE-2024-27980) and callers launch without
 * one, so the shim's target is what has to be handed over. The last
 * `"%dp0%\…"` / `"%~dp0\…"` is the target: an earlier one belongs to the
 * node-executable probe cmd-shim writes when the target has a shebang.
 */
export function resolveCmdShimTarget(shim: string, launchable: RegExp): string | undefined {
    let content: string;
    try {
        content = readFileSync(shim, "utf8");
    } catch {
        return undefined;
    }
    let target: string | undefined;
    for (const match of content.matchAll(/"%(?:dp0%|~dp0)\\?([^"]+)"/gi)) target = match[1];
    if (target === undefined) return undefined;
    const resolved = resolve(dirname(shim), target.split("\\").join("/"));
    return existsSync(resolved) && launchable.test(resolved) ? resolved : undefined;
}

/** Split a Windows `PATH` / `Path` environment variable into unquoted directory entries. */
export function windowsPathDirs(env: NodeJS.ProcessEnv): string[] {
    const rawPath = env.PATH ?? env.Path ?? "";
    return rawPath
        .split(";")
        .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
}
