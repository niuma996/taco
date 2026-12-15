import { resolve } from "node:path";
import type {
    AgentScope,
    ConfigurationLayer,
    EditableLayerRef,
    LayerFilter,
    LayerRef,
} from "@taco-ai/protocol";
import { containsWorkspacePath } from "../workspace/pathIdentity.ts";

export interface ConfigurationLayerRoot {
    path: string;
    layer: LayerRef;
    editable: boolean;
}

interface LayerProvenance {
    layer?: LayerRef;
    editable: boolean;
}

/** Attribute a loaded definition using roots in the loader's winner-first order. */
export function resolveConfigurationLayer(
    definition: { filePath: string; source: "builtin" | "user" },
    roots: readonly ConfigurationLayerRoot[],
    scope?: ConfigurationLayer,
    editablePath?: (filePath: string, root: string) => boolean,
): LayerProvenance {
    if (definition.source === "builtin") return { layer: { layer: "builtin" }, editable: false };
    const file = resolve(definition.filePath);
    const root = roots.find(
        ({ path, layer }) =>
            (!scope || layer.layer === scope) && containsWorkspacePath(resolve(path), file),
    );
    if (!root) return { editable: false };
    const { layer } = root;
    return {
        layer,
        editable: root.editable && (editablePath?.(definition.filePath, root.path) ?? true),
    };
}

/**
 * Invert a layer reference into the scope/dir pair the catalog plumbing
 * uses internally. An exact ref pins one associated directory; a list
 * filter may name the associated layer without one.
 */
export function catalogSelection(params: { layer?: LayerFilter }): {
    scope: ConfigurationLayer | undefined;
    dir: string | undefined;
} {
    const layer = params.layer;
    return {
        scope: layer?.layer,
        dir: layer?.layer === "associated" ? layer.associatedDir : undefined,
    };
}

/** Invert a write's layer into the scope/dir pair the writers use internally. */
export function editableSelection(layer: EditableLayerRef | undefined): {
    scope: AgentScope | undefined;
    dir: string | undefined;
} {
    return {
        scope: layer?.layer,
        dir: layer?.layer === "associated" ? layer.associatedDir : undefined,
    };
}
