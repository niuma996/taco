import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { resourceRoot } from "../runtime/runtimeResources.ts";
import { tacoHome } from "./tacoHome.ts";

/** Scan input annotated with the provenance stamped onto each loaded skill. */
export interface SkillDirInput {
    path: string;
    source: "builtin" | "user";
    /** Explicit configuration layer; compatibility search roots omit this. */
    scope?: "workspace" | "global" | "associated";
}

/**
 * The configuration layers an associated directory contributes.
 *
 * Only the layers the user granted: an associated directory without the
 * `agents` grant contributes no agent directory at all.
 */
export interface AssociatedConfigDirs {
    readonly skillDirs: readonly SkillDirInput[];
    readonly agentDirs: readonly string[];
}

export interface WorkspaceConfigSources {
    skillDirs: SkillDirInput[];
    /** Agent directories in override order — later entries win. */
    agentDirs: string[];
    /**
     * The `.taco/agents` directories of the workspace's own layers.
     *
     * A subset of `agentDirs`: the entries that belong to the workspace
     * rather than to the global default or to another tool. The associated
     * layer is spliced in relative to them.
     */
    workspaceAgentDirs: string[];
    instructionDirs: ReadonlyArray<{
        dir: string;
        label: "project-taco" | "project" | "user-taco" | "user-claude";
    }>;
    /**
     * The associated-directory layers, resolved NOW.
     *
     * A thunk, not a value: the grants are user configuration that changes
     * while the workspace lives, and a captured list would keep serving a
     * directory the user has since revoked — or miss one they just granted.
     * Absent means no associated layer.
     */
    resolveAssociatedDirs?: () => AssociatedConfigDirs;
}

export interface WorkspaceConfigSourcesOptions {
    /**
     * Include global `$TACO_HOME` and `~/.claude` instruction fallbacks (default: true).
     * Pass a thunk when the preference can change while the workspace is live (e.g. bots).
     */
    readonly includeGlobalInstructions?: boolean | (() => boolean);
}

/** Skills and instructions are first-wins; agents override earlier entries. */
export function resolveWorkspaceConfigSources(
    cwd: string,
    projectRoot: string = cwd,
    resolveAssociatedDirs?: () => AssociatedConfigDirs,
    options?: WorkspaceConfigSourcesOptions,
): WorkspaceConfigSources {
    // Normalize skill root paths to forward slashes for consistent cross-platform comparison.
    const fwd = (path: string) => path.replace(/\\/g, "/");
    const home = homedir();
    const userTaco = tacoHome();
    const workspaceAgentDirs = [
        ...(resolvePath(projectRoot) === resolvePath(cwd)
            ? []
            : [resolvePath(projectRoot, ".taco", "agents")]),
        resolvePath(cwd, ".taco", "agents"),
    ];
    return {
        skillDirs: [
            { path: fwd(resolvePath(cwd, ".taco", "skills")), source: "user", scope: "workspace" },
            ...(resolvePath(projectRoot) === resolvePath(cwd)
                ? []
                : [
                      {
                          path: fwd(resolvePath(projectRoot, ".taco", "skills")),
                          source: "user" as const,
                          scope: "workspace" as const,
                      },
                  ]),
            { path: fwd(resolvePath(userTaco, "skills")), source: "user", scope: "global" },
            { path: fwd(resolvePath(home, ".claude", "skills")), source: "user" },
            { path: fwd(resolvePath(home, ".pi", "skills")), source: "user" },
            { path: fwd(resolvePath(resourceRoot(), "skills", "builtin")), source: "builtin" },
        ],
        agentDirs: [
            resolvePath(home, ".claude", "agents"),
            resolvePath(home, ".pi", "agents"),
            resolvePath(userTaco, "agents"),
            ...workspaceAgentDirs,
        ],
        workspaceAgentDirs,
        get instructionDirs() {
            const includeGlobal =
                typeof options?.includeGlobalInstructions === "function"
                    ? options.includeGlobalInstructions()
                    : options?.includeGlobalInstructions !== false;
            return [
                { dir: resolvePath(cwd, ".taco"), label: "project-taco" as const },
                { dir: cwd, label: "project" as const },
                ...(resolvePath(projectRoot) === resolvePath(cwd)
                    ? []
                    : [
                          {
                              dir: resolvePath(projectRoot, ".taco"),
                              label: "project-taco" as const,
                          },
                          { dir: projectRoot, label: "project" as const },
                      ]),
                ...(includeGlobal
                    ? [
                          { dir: userTaco, label: "user-taco" as const },
                          { dir: resolvePath(home, ".claude"), label: "user-claude" as const },
                      ]
                    : []),
            ];
        },
        resolveAssociatedDirs,
    };
}

/**
 * The full skill directory list, in priority order (first match by name wins).
 *
 * The associated layer sits between the workspace's own directories and the
 * global default: an explicit per-workspace grant is more specific than the
 * machine-wide default, but a repo-committed definition still wins over a
 * shared directory.
 */
export function resolveSkillDirs(sources: WorkspaceConfigSources): SkillDirInput[] {
    const associated = sources.resolveAssociatedDirs?.().skillDirs ?? [];
    if (associated.length === 0) return sources.skillDirs;
    const out: SkillDirInput[] = [];
    let inserted = false;
    for (const dir of sources.skillDirs) {
        // The associated layer goes before the first global entry — the
        // workspace's own directories keep the lead.
        if (!inserted && dir.scope === "global") {
            out.push(...associated);
            inserted = true;
        }
        out.push(dir);
    }
    // A source list without a global entry (an injected one) still gets the
    // associated layer, at the end.
    if (!inserted) out.push(...associated);
    return out;
}

/**
 * The full agent directory list, in priority order (later entries override
 * earlier ones by agentType).
 *
 * The associated layer sits between the global default and the workspace's
 * own directories: the reverse of the skill list's placement, because the
 * two catalogs merge in opposite directions. The resulting precedence is the
 * same — the workspace's own definitions win.
 */
export function resolveAgentDirs(sources: WorkspaceConfigSources): string[] {
    const associated = sources.resolveAssociatedDirs?.().agentDirs ?? [];
    if (associated.length === 0) return sources.agentDirs;
    // Reversed: the agent catalog lets a later directory override an earlier
    // one, so the user's first-listed associated directory must come last to
    // win — the same outcome the skill list gets from its forward order.
    const ordered = [...associated].reverse();
    const firstWorkspace = sources.agentDirs.findIndex((dir) =>
        sources.workspaceAgentDirs.includes(dir),
    );
    if (firstWorkspace === -1) return [...sources.agentDirs, ...ordered];
    return [
        ...sources.agentDirs.slice(0, firstWorkspace),
        ...ordered,
        ...sources.agentDirs.slice(firstWorkspace),
    ];
}
