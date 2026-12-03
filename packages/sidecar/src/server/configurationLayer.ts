import { resolve } from "node:path";
import type { AgentScope, ConfigurationLayer, LayerRef } from "@taco-ai/protocol";
import { containsWorkspacePath } from "../workspace/pathIdentity.ts";

export interface ConfigurationLayerRoot {
    path: string;
    layer: LayerRef;
    editable: boolean;
}

interface LayerProvenance {
    layer?: LayerRef;
    editable: boolean;
    scope?: AgentScope;
    associatedDir?: string;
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
        ...(layer.layer !== "builtin" ? { scope: layer.layer } : {}),
        ...(layer.layer === "associated" ? { associatedDir: layer.associatedDir } : {}),
    };
}

/** Prefer an exact layer reference; legacy scope/dir can still select a whole layer. */
export function catalogSelection(params: {
    layer?: LayerRef;
    scope?: ConfigurationLayer;
    dir?: string;
}) {
    if (!params.layer) return { scope: params.scope, dir: params.dir };
    return {
        scope: params.layer.layer,
        dir: params.layer.layer === "associated" ? params.layer.associatedDir : undefined,
    };
}
