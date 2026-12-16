/**
 * Master Bot identity guard and tiered `$TACO_HOME` filesystem access policy.
 *
 * Master is a global singleton (`id === MASTER_BOT_ID`) intended to coordinate
 * workspaces, peer bots, and IM sessions with minimal approval friction while
 * keeping credential/config files isolated.
 */

import { join, resolve } from "node:path";
import { type BotProfile, MASTER_BOT_ID } from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";

/**
 * Single source of truth for Master Bot identity.
 * Only the canonical `MASTER_BOT_ID` counts — a hand-edited `isMaster: true`
 * flag on any other bot id is never honoured.
 */
export function isMasterBot(bot: Pick<BotProfile, "id"> | string | undefined | null): boolean {
    if (!bot) return false;
    return typeof bot === "string" ? bot === MASTER_BOT_ID : bot.id === MASTER_BOT_ID;
}

export interface MasterTacoHomeAccess {
    /** Tier 1: writable directories under `$TACO_HOME` (also readable & shell-authorized). */
    readonly writableRoots: readonly string[];
    /** Tier 2: read-only paths under `$TACO_HOME` (sessions, bots, groups, policies, work). */
    readonly readOnlyPaths: readonly string[];
    /** Tier 2 directory subset eligible for shell `allowedRoots` (`cd`). */
    readonly readOnlyDirs: readonly string[];
    /** Tier 3: sensitive credential/config paths that remain blocked from auto-allow. */
    readonly deniedPaths: readonly string[];
}

const MASTER_WRITABLE_SUBDIRS = ["workspace", "skills", "agents", "memory"] as const;

const MASTER_READONLY_SUBDIRS = [
    "sessions",
    "bots",
    "bot-groups",
    "work",
    "work-queue",
    "jobs",
    "inbox",
    "artifacts",
    "checkpoints",
    "im-workspace-policies",
] as const;

const MASTER_READONLY_FILES = ["known-workspaces.json", "workspace-associations.json"] as const;

const MASTER_DENIED_ENTRIES = ["taco.json", "channels", "signing", "desktop.json"] as const;

/** Resolve the tiered `$TACO_HOME` access sets live for the Master Bot. */
export function resolveMasterTacoHomeAccess(home: string = tacoHome()): MasterTacoHomeAccess {
    const base = resolve(home);
    const writableRoots = MASTER_WRITABLE_SUBDIRS.map((sub) => join(base, sub));
    const readOnlyDirs = MASTER_READONLY_SUBDIRS.map((sub) => join(base, sub));
    const readOnlyFiles = MASTER_READONLY_FILES.map((file) => join(base, file));
    const deniedPaths = MASTER_DENIED_ENTRIES.map((entry) => join(base, entry));
    return {
        writableRoots,
        readOnlyPaths: [...readOnlyDirs, ...readOnlyFiles],
        readOnlyDirs,
        deniedPaths,
    };
}

/**
 * True when a shell command string references a Tier 3 sensitive `$TACO_HOME`
 * entry (`taco.json`, `channels/`, `signing/`, `desktop.json`).
 *
 * Used in `auto` mode to force confirmation on sensitive `$TACO_HOME` paths
 * (skipping silent auto-allow and model review) so credentials and global
 * permission rules are never silently accessed.
 */
export function commandTouchesMasterDeniedPath(
    command: string,
    home: string = tacoHome(),
): boolean {
    const base = resolve(home);
    for (const entry of MASTER_DENIED_ENTRIES) {
        const abs = join(base, entry);
        if (command.includes(abs)) return true;
        // Catch `~/` or `$TACO_HOME/` or relative references like `.taco/taco.json`, `.taco/channels`.
        if (
            command.includes(`/.taco/${entry}`) ||
            command.includes(`TACO_HOME/${entry}`) ||
            command.includes(`TACO_HOME\\/${entry}`)
        ) {
            return true;
        }
    }
    return false;
}
