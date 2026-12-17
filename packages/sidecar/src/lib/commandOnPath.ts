/**
 * Whether a bare command name is executable on PATH.
 *
 * The sidecar merges the login-shell PATH into `process.env.PATH` at startup,
 * so this sees the same binaries an agent shell would. Names with a path
 * separator are rejected — this is a command lookup, not a file open.
 */

import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_WIN_PATHEXT = ".COM;.EXE;.BAT;.CMD";

export function commandOnPath(
    name: string,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): boolean {
    if (!name || name.includes("/") || name.includes("\\")) return false;
    const isWin = platform === "win32";
    const winExts = isWin
        ? (env.PATHEXT ?? DEFAULT_WIN_PATHEXT)
              .split(";")
              .map((ext) => ext.trim().toLowerCase())
              .filter(Boolean)
        : [];
    const names = isWin ? [name, ...winExts.map((ext) => `${name}${ext}`)] : [name];
    const rawPath = isWin ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
    const dirs = rawPath
        .split(isWin ? ";" : ":")
        .map((dir) => (isWin ? dir.replace(/^"(.*)"$/, "$1") : dir))
        .filter(Boolean);
    for (const dir of dirs) {
        for (const candidate of names) {
            const fullPath = join(dir, candidate);
            try {
                if (!statSync(fullPath).isFile()) continue;
                if (!isWin) accessSync(fullPath, constants.X_OK);
                return true;
            } catch {
                // Not present or not executable in this directory.
            }
        }
    }
    return false;
}
