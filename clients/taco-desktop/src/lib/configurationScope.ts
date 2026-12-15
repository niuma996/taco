import type {
    AgentEntry,
    ConfigurationLayer,
    EditableLayerRef,
    LayerFilter,
    LayerRef,
    SkillEntry,
} from "@taco-ai/protocol";

/** Source layers are independent of filesystem or IM target selection. */
export type ConfigurationScope = "effective" | "compat" | ConfigurationLayer;
export type ConfigurationScopeVariant = "catalog" | "runtime" | "target";

type CatalogEntry = Pick<AgentEntry, "layer" | "filePath">;

export function catalogEntryKey<T extends CatalogEntry>(entry: T, name: string): string {
    const ref = entry.layer;
    const layer = ref
        ? ref.layer === "associated"
            ? `${ref.layer}:${ref.associatedDir}`
            : ref.layer
        : "unlayered";
    return entry.filePath ? `${layer}:${entry.filePath}` : `${layer}:${name}`;
}

export function catalogLayerCounts<T extends CatalogEntry>(
    entries: readonly T[],
): Record<ConfigurationScope, number> {
    const counts: Record<ConfigurationScope, number> = {
        effective: entries.length,
        compat: 0,
        builtin: 0,
        global: 0,
        workspace: 0,
        associated: 0,
    };
    for (const entry of entries) {
        const layer = entry.layer?.layer;
        // A compatibility import belongs to no layer: it takes effect, but no
        // configuration directory holds it.
        if (layer) counts[layer] += 1;
        else counts.compat += 1;
    }
    return counts;
}

export function entryLayer(entry: CatalogEntry | undefined): LayerRef | undefined {
    // A compatibility import carries no layer: it lives outside every
    // configuration layer, so it stays unlayered.
    return entry?.layer;
}

/** Does a catalog entry live in the layer a write targeted? */
export function entryInScope<T extends CatalogEntry>(entry: T, ref: LayerRef): boolean {
    if (!entry.layer) return false;
    if (ref.layer === "associated") {
        return (
            entry.layer.layer === "associated" && entry.layer.associatedDir === ref.associatedDir
        );
    }
    return entry.layer.layer === ref.layer;
}

/** The write-target identity of a server provenance layer, when the editor owns it. */
export function editableLayer(layer: LayerRef | undefined): EditableLayerRef | undefined {
    if (!layer || layer.layer === "builtin") return undefined;
    return layer.layer === "associated"
        ? { layer: "associated", associatedDir: layer.associatedDir }
        : { layer: layer.layer };
}

function filterScope<T extends CatalogEntry>(
    entries: readonly T[],
    scope: ConfigurationScope,
    associatedDir?: string,
): T[] {
    if (scope === "effective") return [...entries];
    if (scope === "compat") {
        // The compatibility directories are not a server-side layer, so the
        // effective catalog is what this view filters.
        return entries.filter((entry) => entry.layer === undefined);
    }
    return entries.filter((entry) => {
        const ref = entry.layer;
        return (
            ref?.layer === scope &&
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

/** The list-filter `layer` param for a pane view. */
export function layerFilterFor(
    scope: ConfigurationScope,
    associatedDir?: string,
): LayerFilter | undefined {
    if (scope === "effective" || scope === "compat") return undefined;
    return scope === "associated"
        ? { layer: "associated", ...(associatedDir !== undefined ? { associatedDir } : {}) }
        : { layer: scope };
}
