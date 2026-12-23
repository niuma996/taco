/**
 * associatedConfigSources — config layers contributed by associated directories: default association only widens command scope/write fence; optional per-directory agents or skills grant includes its .taco/agents or .taco/skills in workspace config.
 * Grants are per directory per workspace (dir shared with two workspaces grants each separately).
 */

import { resolve as resolvePath } from "node:path";
import type { WorkspaceAssociationEntry } from "@taco-ai/protocol";
import type { AssociatedConfigDirs, SkillDirInput } from "../config/workspaceConfigSources.ts";

const EMPTY: AssociatedConfigDirs = { skillDirs: [], agentDirs: [] };

/**
 * Map a resolved association set to its configuration layers.
 *
 * A directory without the matching grant contributes nothing — the layer is
 * simply absent, not present-and-empty.
 */
export function resolveAssociatedConfigDirs(
    entries: readonly WorkspaceAssociationEntry[] | undefined,
): AssociatedConfigDirs {
    if (!entries || entries.length === 0) return EMPTY;
    const skillDirs: SkillDirInput[] = [];
    const agentDirs: string[] = [];
    for (const entry of entries) {
        if (typeof entry?.path !== "string" || entry.path.length === 0) continue;
        if (entry.grants?.skills === true) {
            skillDirs.push({
                path: resolvePath(entry.path, ".taco", "skills"),
                source: "user",
                scope: "associated",
            });
        }
        if (entry.grants?.agents === true) {
            agentDirs.push(resolvePath(entry.path, ".taco", "agents"));
        }
    }
    if (skillDirs.length === 0 && agentDirs.length === 0) return EMPTY;
    return { skillDirs, agentDirs };
}

/**
 * The associated roots that carry a given grant.
 *
 * The roots themselves, not their layer directories — the write path is
 * derived from them (`<root>/.taco/skills`).
 */
export function associatedRootsWithGrant(
    entries: readonly WorkspaceAssociationEntry[] | undefined,
    grant: "agents" | "skills",
): string[] {
    if (!entries) return [];
    return entries
        .filter((e) => typeof e?.path === "string" && e.grants?.[grant] === true)
        .map((e) => e.path);
}
