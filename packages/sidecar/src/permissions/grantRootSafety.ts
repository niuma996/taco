/**
 * Shared forbidden-grant rules for associated directories AND IM custom execution dirs (both become or widen roots measured by read/write fences).
 * Prevents granting $TACO_HOME (API keys in taco.json + shell rules — could disable approvals) when policy path previously bypassed association-store checks.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BOT_CWD_PREFIX, IM_CWD_PREFIX, isValidBotId } from "@taco-ai/protocol";
import { botGroupsRoot } from "../bots/botGroupPaths.ts";
import { tacoHome } from "../config/tacoHome.ts";

export type GrantRootVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Resolve a path to its real form, tolerating a not-yet-existing tail.
 *
 * A granted directory must exist, but these checks also run on paths that
 * later go away (a directory the user deleted after granting).
 * `realpathSync` on a missing path throws, so the ancestor walk keeps the
 * comparison meaningful for a path that has since disappeared.
 */
export function realpathBestEffort(target: string): string {
    let current = path.resolve(target);
    for (;;) {
        try {
            return fs.realpathSync(current);
        } catch {
            const parent = path.dirname(current);
            if (parent === current) return path.resolve(target);
            current = parent;
        }
    }
}

/**
 * True when `candidate` is `ancestor` or lives beneath it.
 *
 * Both sides are realpath'd first: a symlinked parent must not turn a
 * lexically-inside path into an outside one, nor the reverse.
 */
export function isSameOrInside(candidate: string, ancestor: string): boolean {
    const rel = path.relative(ancestor, candidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * checkGrantRootSafety — rejects non-absolute or unsafe grant roots: $TACO_HOME (taco.json keys/rules and sessions — grant lets model disable approvals) and filesystem root / home dir ('everything' dirs).
 * Reason phrased to follow caller subject prefix.
 */
export function checkGrantRootSafety(root: string): GrantRootVerdict {
    if (!path.isAbsolute(root)) {
        return { ok: false, reason: `must be an absolute path: ${root}` };
    }
    if (root.startsWith(IM_CWD_PREFIX) || root.startsWith(BOT_CWD_PREFIX)) {
        return {
            ok: false,
            reason: `must be a filesystem path, not a virtual workspace: ${root}`,
        };
    }
    const real = realpathBestEffort(root);
    const home = realpathBestEffort(tacoHome());
    const rawDefaultWorkspace = path.join(home, "workspace");
    let defaultWorkspace = rawDefaultWorkspace;
    try {
        defaultWorkspace = fs.realpathSync(rawDefaultWorkspace);
    } catch {
        // Not created yet — keep the lexical path beneath `home` so we never
        // walk back up to `home` itself.
    }
    if (isSameOrInside(real, home) || isSameOrInside(home, real)) {
        // The default user workspace (`$TACO_HOME/workspace`) is explicitly
        // safe to associate/report; `$TACO_HOME` itself and every other
        // internal directory remain forbidden.
        if (!isSameOrInside(real, defaultWorkspace)) {
            return {
                ok: false,
                reason: `must not be inside or contain the Taco home directory: ${root}`,
            };
        }
    }
    if (real === path.parse(real).root) {
        return { ok: false, reason: `must not be the filesystem root: ${root}` };
    }
    if (real === realpathBestEffort(os.homedir())) {
        return { ok: false, reason: `must not be the home directory: ${root}` };
    }
    return { ok: true };
}

/**
 * Narrow exception for taco-owned group shared workspaces:
 * `$TACO_HOME/bot-groups/<groupId>/workspace` is the only $TACO_HOME path that
 * may enter a bot's associated roots. The path must be an existing, non-symlink
 * directory leaf whose realpath equals the canonical group workspace, so a
 * symlinked group dir cannot smuggle arbitrary directories past the guard.
 */
export function isSafeGroupWorkspaceRoot(root: string): boolean {
    if (!path.isAbsolute(root)) return false;
    const normalized = path.resolve(root);
    const groupsRoot = path.resolve(botGroupsRoot());
    const rel = path.relative(groupsRoot, normalized);
    const parts = rel.split(path.sep);
    if (parts.length !== 2 || parts[1] !== "workspace") return false;
    const groupId = parts[0] as string;
    if (!isValidBotId(groupId)) return false;
    const groupDir = path.join(groupsRoot, groupId);
    try {
        const groupStat = fs.lstatSync(groupDir);
        if (!groupStat.isDirectory() || groupStat.isSymbolicLink()) return false;
        const workspaceStat = fs.lstatSync(normalized);
        if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) return false;
    } catch {
        return false;
    }
    const expected = path.join(realpathBestEffort(groupsRoot), groupId, "workspace");
    return realpathBestEffort(normalized) === expected;
}
