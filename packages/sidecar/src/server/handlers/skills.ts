/**
 * skills.* handler — list skills loaded into the workspace and read
 * their content. Populated by loadSourcedSkills during
 * ensureWorkspace from <cwd>/.taco/skills, $TACO_HOME/skills,
 * ~/.claude/skills, ~/.pi/skills, and built-in skills/builtin
 * (see resolveWorkspaceConfigSources); each skill is tagged source: "builtin" |
 * "user" (TacoSkill, see tacoSkill.ts). skills.content enforces a
 * filePath whitelist to block path traversal outside the workspace.
 */

import * as nodeFs from "node:fs/promises";
import * as nodePath from "node:path";
import type {
    CatalogScope,
    SkillContentResult,
    SkillEntry,
    SkillsDeleteResult,
    SkillsListResult,
    SkillsWriteResult,
} from "@taco-ai/protocol";
import { resolveSkillDirs } from "../../config/workspaceConfigSources.ts";
import { loadSkillCatalog } from "../../skills/skillCatalog.ts";
import { parseSkillDocument } from "../../skills/skillFrontmatter.ts";
import type { TacoSkill } from "../../skills/tacoSkill.ts";
import { associatedRootsWithGrant } from "../../workspace/associatedConfigSources.ts";
import { containsWorkspacePath, workspaceAccessPath } from "../../workspace/pathIdentity.ts";
import {
    type ConfigurationLayerRoot,
    catalogSelection,
    resolveConfigurationLayer,
} from "../configurationLayer.ts";
import { type MethodCtx, RpcHandlerError, registerMethod } from "../methodRegistry.ts";
import { deleteSkill, type SkillScopeContext, skillsDirFor, writeSkill } from "./skillsWrite.ts";

/**
 * Where a request's scopes resolve.
 *
 * The workspace layer is the execution cwd's `.taco/skills`; the associated
 * layers are the roots the user granted the `skills` grant to.
 */
function scopeContext(workspace: MethodCtx<unknown>["workspace"]): SkillScopeContext {
    return {
        workspaceDir: workspace.executionCwd,
        associatedSkillDirs: associatedRootsWithGrant(workspace.associatedEntries(), "skills"),
    };
}

function skillProvenance(
    sources: ReturnType<typeof sourcesForRequest>,
    scope: CatalogScope | undefined,
    ctx: SkillScopeContext,
) {
    const associated = new Map(
        (ctx.associatedSkillDirs ?? []).map((dir) => [
            nodePath.resolve(skillsDirFor("associated", ctx, dir)),
            dir,
        ]),
    );
    const roots = resolveSkillDirs(sources).flatMap<ConfigurationLayerRoot>(
        ({ path, scope: layer }) => {
            if (!layer) return [];
            if (layer === "associated") {
                const associatedDir = associated.get(nodePath.resolve(path));
                return associatedDir === undefined
                    ? []
                    : [{ path, layer: { layer, associatedDir }, editable: true }];
            }
            return [
                {
                    path,
                    layer: { layer },
                    editable: nodePath.resolve(path) === nodePath.resolve(skillsDirFor(layer, ctx)),
                },
            ];
        },
    );
    return (skill: Pick<TacoSkill, "source" | "filePath">) =>
        // A compatibility import matches no layer root, so it carries no
        // layer: claiming one would put it in a layer it does not live in.
        resolveConfigurationLayer(skill, roots, scope, (filePath, root) =>
            containsWorkspacePath(workspaceAccessPath(root), workspaceAccessPath(filePath)),
        );
}

/**
 * Restrict an associated scan to the one granted root the user opened.
 *
 * Filtering after the catalog scan is too late: same-name skills are already
 * deduped across associated directories, so the selected directory's version
 * could be missing from the result. Restrict the scan itself instead.
 */
function sourcesForRequest(
    workspace: MethodCtx<unknown>["workspace"],
    scope: CatalogScope | undefined,
    dir: string | undefined,
) {
    if (scope !== "associated" || dir === undefined) return workspace.configSources;
    const granted = workspace.configSources
        .resolveAssociatedDirs?.()
        .skillDirs.find(
            (entry) => nodePath.resolve(entry.path) === nodePath.resolve(dir, ".taco", "skills"),
        );
    if (!granted) {
        throw new RpcHandlerError(
            "invalid_params",
            `not an associated directory with the skills grant: ${dir}`,
        );
    }
    return {
        ...workspace.configSources,
        resolveAssociatedDirs: () => ({
            skillDirs: [granted],
            agentDirs: [],
        }),
    };
}

export function registerSkillsHandlers(): void {
    registerMethod(
        "skillsList",
        true,
        async ({ server, workspace, params }): Promise<SkillsListResult> => {
            const { scope, dir } = catalogSelection(params);
            const sources = sourcesForRequest(workspace, scope, dir);
            const scan = scope
                ? await loadSkillCatalog(
                      workspace.executionCwd,
                      server.extensionRegistry?.extensionSkillDirs() ?? [],
                      scope,
                      sources,
                  )
                : undefined;
            const skills = scan?.skills ?? [...(workspace.resources.skills ?? [])];
            if (scope === undefined) {
                // Runtime winners keep unlayered compatibility sources visible; scoped scans restore losers.
                const paths = new Set(skills.map((skill) => nodePath.resolve(skill.filePath)));
                const layers = await Promise.all(
                    (["workspace", "associated", "global", "builtin"] as const).map((scope) =>
                        loadSkillCatalog(
                            workspace.executionCwd,
                            server.extensionRegistry?.extensionSkillDirs() ?? [],
                            scope,
                            sources,
                        ),
                    ),
                );
                for (const skill of layers.flatMap((layer) => layer.skills)) {
                    const path = nodePath.resolve(skill.filePath);
                    if (paths.has(path)) continue;
                    paths.add(path);
                    skills.push(skill);
                }
            }
            const ctx = scopeContext(workspace);
            const provenance = skillProvenance(sources, scope, ctx);
            const effectiveProvenance = skillProvenance(workspace.configSources, undefined, ctx);
            const winners = new Map(
                (workspace.resources.skills ?? []).map((w) => [
                    w.name,
                    {
                        filePath: w.filePath,
                        resolvedFilePath: nodePath.resolve(w.filePath),
                        layer: effectiveProvenance(w).layer,
                    },
                ]),
            );
            const entries: SkillEntry[] = skills.map((s) => {
                const layerMeta = provenance(s);
                const winner = winners.get(s.name);
                const isShadowed =
                    winner !== undefined &&
                    winner.layer !== undefined &&
                    nodePath.resolve(s.filePath) !== winner.resolvedFilePath;
                return {
                    name: s.name,
                    description: s.description,
                    filePath: s.filePath,
                    disableModelInvocation: s.disableModelInvocation,
                    inlineOnly: s.inlineOnly,
                    ...layerMeta,
                    ...(isShadowed
                        ? {
                              shadowed: true,
                              // The source of the shadow is the same in every
                              // view: name the file that won, not only the
                              // layer that holds it.
                              shadowedBy:
                                  winner.layer !== undefined
                                      ? { ...winner.layer, filePath: winner.filePath }
                                      : winner.layer,
                          }
                        : {}),
                };
            });
            // Omit the key entirely when there is nothing wrong, rather than
            // sending `diagnostics: []`. Clients written before this field
            // existed then see a byte-identical result in the common case.
            const diagnostics = scan?.diagnostics ?? workspace.skillDiagnostics ?? [];
            const associatedDirs = [...(ctx.associatedSkillDirs ?? [])];
            return {
                ...(diagnostics.length > 0 ? { diagnostics: [...diagnostics] } : {}),
                ...(associatedDirs.length > 0 ? { associatedDirs } : {}),
                skills: entries,
            };
        },
    );

    registerMethod(
        "skillContent",
        true,
        async ({ server, workspace, params }): Promise<SkillContentResult> => {
            const { scope: requestedScope, dir: requestedDir } = catalogSelection(params);
            const sources = sourcesForRequest(workspace, requestedScope, requestedDir);
            const scan = requestedScope
                ? await loadSkillCatalog(
                      workspace.executionCwd,
                      server.extensionRegistry?.extensionSkillDirs() ?? [],
                      requestedScope,
                      sources,
                  )
                : undefined;
            const { absPath, skill } = resolveLoadedSkill(
                workspace,
                params.filePath,
                "skill content",
                scan?.skills,
            );
            const content = await nodeFs.readFile(absPath, "utf-8");
            // The editor edits structure, not text: hand it the parsed
            // frontmatter and body so block scalars and block lists survive.
            const { frontmatter, body } = parseSkillDocument(content);
            const { layer, editable } = skillProvenance(
                sources,
                requestedScope,
                scopeContext(workspace),
            )(skill);
            return { content, frontmatter, body, ...(layer ? { layer } : {}), editable };
        },
    );

    registerMethod(
        "skillsWrite",
        true,
        async ({ workspace, params }): Promise<SkillsWriteResult> => {
            await workspace.assertExecutionAvailable();
            const written = await writeSkill(params, scopeContext(workspace));
            // The catalog is the source of truth for what the model can
            // invoke, so a new definition has to land in it before the editor
            // reports success.
            await workspace.reloadSkillsNow();
            return written;
        },
    );

    registerMethod(
        "skillsDelete",
        true,
        async ({ workspace, params }): Promise<SkillsDeleteResult> => {
            await workspace.assertExecutionAvailable();
            const removed = await deleteSkill(params, scopeContext(workspace));
            await workspace.reloadSkillsNow();
            return removed;
        },
    );
}

/**
 * Resolve a client-supplied skill path, enforcing that it is one the loader
 * already found.
 *
 * filePath must be in the already-loaded skill list — clients only construct it
 * from values returned by skills.list, but the RPC layer cannot trust the
 * client, so the whitelist blocks arbitrary path reads.
 *
 * Resolve against executionCwd (where skills were actually loaded), not
 * sessionCwd. For an IM workspace with a binding, the two differ, and using the
 * wrong base would silently shadow the loaded root if filePath ever became
 * relative. The whitelist still makes this safe today; using the right base
 * documents the intent.
 *
 * Both sides are compared in forward-slash form so the whitelist holds on
 * Windows regardless of whether the loader stored backslash (native) or
 * forward-slash (normalized via SlashNormalizedExecutionEnv / resolveWorkspaceConfigSources)
 * separators.
 */
function resolveLoadedSkill(
    workspace: MethodCtx<unknown>["workspace"],
    filePath: string,
    what: string,
    skills = workspace.resources.skills ?? [],
) {
    const absPath = nodePath.resolve(workspace.executionCwd, filePath);
    const fwd = (p: string) => p.replace(/\\/g, "/");
    const skill = skills.find((entry) => fwd(entry.filePath) === fwd(absPath));
    if (!skill) {
        throw new Error(`${what} not available: ${filePath}`);
    }
    return { absPath, skill };
}
