import type { AgentEntry, AgentScope, CatalogScope, LayerRef, SkillEntry } from "@taco-ai/protocol";

/** Source layers are independent of filesystem or IM target selection. */
export type ConfigurationScope = "effective" | CatalogScope;
export type ConfigurationScopeVariant = "catalog" | "runtime" | "target";

type CatalogEntry = Pick<AgentEntry, "scope" | "source" | "associatedDir" | "layer">;

export function entryLayer(entry: CatalogEntry | undefined): LayerRef | undefined {
    if (entry?.layer) return entry.layer;
    if (!entry) return undefined;
    if (entry.source === "builtin") return { layer: "builtin" };
    if (entry.scope === "associated") {
        return entry.associatedDir
            ? { layer: "associated", associatedDir: entry.associatedDir }
            : undefined;
    }
    return entry.scope ? { layer: entry.scope } : undefined;
}

/** Adapt server provenance to the existing mutation and form fields. */
export function editorLocation(
    layer: LayerRef | undefined,
): { scope: AgentScope; dir?: string } | undefined {
    if (!layer || layer.layer === "builtin") return undefined;
    return layer.layer === "associated"
        ? { scope: layer.layer, dir: layer.associatedDir }
        : { scope: layer.layer };
}

function filterScope<T extends CatalogEntry>(
    entries: readonly T[],
    scope: ConfigurationScope,
    associatedDir?: string,
): T[] {
    if (scope === "effective") return [...entries];
    return entries.filter((entry) => {
        const ref = entryLayer(entry);
        return (
            (ref?.layer ?? entry.scope) === scope &&
            (scope !== "associated" ||
                associatedDir === undefined ||
                (ref?.layer === "associated" && ref.associatedDir === associatedDir))
        );
    });
}

export function filterAgentScope<T extends CatalogEntry>(
    agents: readonly T[],
    scope: ConfigurationScope,
    associatedDir?: string,
): T[] {
    return filterScope(agents, scope, associatedDir);
}

export function filterSkillScope<T extends Pick<SkillEntry, keyof CatalogEntry>>(
    skills: readonly T[],
    scope: ConfigurationScope,
    associatedDir?: string,
): T[] {
    return filterScope(skills, scope, associatedDir);
}

/** Put the directory opened from the associations dialog first, for new forms. */
export function prioritizeAssociatedDir(
    dirs: readonly string[],
    preferred: string | undefined,
): string[] {
    if (preferred === undefined || !dirs.includes(preferred)) return [...dirs];
    return [preferred, ...dirs.filter((dir) => dir !== preferred)];
}
