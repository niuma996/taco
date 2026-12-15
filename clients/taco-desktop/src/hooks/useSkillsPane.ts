import type {
    EditableLayerRef,
    LayerRef,
    SkillDiagnosticEntry,
    SkillEntry,
} from "@taco-ai/protocol";
import { asWorkspaceId } from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient";
import {
    type ConfigurationScope,
    catalogEntryKey,
    catalogLayerCounts,
    entryInScope,
    filterSkillScope,
    layerFilterFor,
} from "../lib/configurationScope";
import { queryError, resourceQueryKey } from "../lib/queries/queryClient";

interface SkillSaveInput {
    /** The layer the write targets; the associated variant pins its directory. */
    layer: EditableLayerRef;
    name: string;
    description: string;
    whenToUse?: string;
    runAs?: "inline" | "subagent";
    inlineOnly?: boolean;
    allowedTools?: string[];
    model?: string;
    body: string;
}

export interface UseSkillsPaneResult {
    /** Skills matching the current query (case-insensitive name/description substring). */
    skills: SkillEntry[];
    /** Total loaded before filtering — the pane shows `shown/total` next to the search box. */
    totalCount: number;
    layerCounts: Record<ConfigurationScope, number>;
    /** The latest list failure, cleared by a successful refetch. */
    skillsError: string | null;
    query: string;
    setQuery: (q: string) => void;
    diagnostics: SkillDiagnosticEntry[];
    selectedSkillName: string | null;
    selectedSkillKey: string | null;
    setSelectedSkillName: (name: string | null) => void;
    setSelectedSkillKey: (key: string | null) => void;
    skillContent: string;
    /** The selected skill's parsed frontmatter — the editor prefills from it. */
    skillFrontmatter: Record<string, unknown>;
    /** The selected skill's body, frontmatter excluded. */
    skillBody: string;
    skillLayer?: LayerRef;
    skillEditable?: boolean;
    skillContentLoading: boolean;
    skillContentError: string | null;
    /** The associated directories the user granted the skills layer to. */
    associatedDirs: string[];
    saving: boolean;
    saveSkill: (input: SkillSaveInput) => Promise<void>;
    deleteSkill: (name: string, layer?: EditableLayerRef) => Promise<void>;
}

/** Cached remote data is independent from this pane's filter and selection. */
export function useSkillsPane(
    client: TacoClient,
    active: boolean,
    activeCwd: string | undefined,
    viewScope: ConfigurationScope = "effective",
    associatedDir?: string,
): UseSkillsPaneResult {
    const queryClient = useQueryClient();
    const [query, setQuery] = useState("");
    const [saving, setSaving] = useState(false);
    // A mutation must not revive an earlier target/layer.
    const paneGeneration = useRef(0);
    const [selection, setSelection] = useState({
        client,
        activeCwd,
        viewScope,
        associatedDir,
        key: null as string | null,
        name: null as string | null,
        /** The layer a write targeted, so a same-name entry keeps its identity. */
        layer: undefined as LayerRef | undefined,
    });
    const listQuery = (scope: ConfigurationScope) => {
        // The compatibility directories are not a server-side layer, so that
        // view reads the effective catalog and filters it here.
        const serverScope = scope === "compat" ? "effective" : scope;
        return {
            retry: false,
            queryKey: resourceQueryKey(
                client,
                "skills",
                activeCwd,
                serverScope,
                serverScope === "associated" ? associatedDir : undefined,
            ),
            enabled: active && Boolean(activeCwd),
            queryFn: ({ signal }: { signal: AbortSignal }) => {
                signal.throwIfAborted();
                const layer = layerFilterFor(serverScope, associatedDir);
                return client.skillsList({
                    workspace: asWorkspaceId(activeCwd as string),
                    ...(layer ? { layer } : {}),
                });
            },
        };
    };
    const list = useQuery(listQuery(viewScope));
    const effectiveList = useQuery({
        ...listQuery("effective"),
        enabled: active && Boolean(activeCwd) && viewScope !== "effective",
    });
    const scopedSkills = useMemo(
        () => filterSkillScope(list.data?.skills ?? [], viewScope, associatedDir),
        [list.data, viewScope, associatedDir],
    );
    const currentSelection =
        selection.client === client &&
        selection.activeCwd === activeCwd &&
        selection.viewScope === viewScope &&
        selection.associatedDir === associatedDir
            ? selection
            : null;
    // Two layers can hold a skill of the same name; the layer a write
    // targeted decides which one the selection means.
    const selectedLayer = currentSelection?.layer;
    const named = scopedSkills.filter((skill) => skill.name === currentSelection?.name);
    const inLayer =
        selectedLayer === undefined
            ? undefined
            : named.find((skill) => entryInScope(skill, selectedLayer));
    const known =
        scopedSkills.find(
            (skill) => catalogEntryKey(skill, skill.name) === currentSelection?.key,
        ) ??
        inLayer ??
        named[0] ??
        scopedSkills[0];
    const selectedSkillName = known?.name ?? null;
    const content = useQuery({
        retry: false,
        queryKey: resourceQueryKey(
            client,
            "skill-content",
            activeCwd,
            viewScope,
            associatedDir,
            known?.filePath,
            known?.layer?.layer,
            known?.layer?.layer === "associated" ? known.layer.associatedDir : undefined,
        ),
        enabled: active && Boolean(activeCwd && known),
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            // The compatibility view reads the effective catalog, so it asks
            // for the definition without naming a layer.
            return client.skillContent({
                workspace: asWorkspaceId(activeCwd as string),
                filePath: known?.filePath ?? "",
                ...(known?.layer ? { layer: known.layer } : {}),
            });
        },
    });
    const skills = useMemo(() => {
        const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
        return terms.length
            ? scopedSkills.filter((skill) => {
                  const text = `${skill.name} ${skill.description ?? ""}`.toLowerCase();
                  return terms.every((term) => text.includes(term));
              })
            : scopedSkills;
    }, [query, scopedSkills]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: each pane identity transition invalidates mutation ownership.
    useEffect(() => {
        paneGeneration.current += 1;
        setSaving(false);
    }, [active, activeCwd, viewScope, associatedDir, client]);

    const reload = useCallback(
        async (generation: number) => {
            const prefix = resourceQueryKey(client, "skills");
            // Invalidate every skill list and every loaded skill body for this
            // target: a write can change both, and the body's key carries the
            // file path rather than the name, so name-matching would miss it.
            const predicate = ({ queryKey: key }: { queryKey: readonly unknown[] }) => {
                if (key[0] !== prefix[0] || key[1] !== prefix[1]) return false;
                if (key[2] !== "skills" && key[2] !== "skill-content") return false;
                return key[3] === activeCwd;
            };
            const current = () => generation === paneGeneration.current;
            await queryClient.cancelQueries({ predicate, type: current() ? "all" : "inactive" });
            await queryClient.invalidateQueries(
                { predicate, refetchType: current() ? "active" : "none" },
                { cancelRefetch: false },
            );
        },
        [activeCwd, client, queryClient],
    );

    const saveSkill = useCallback(
        async (input: SkillSaveInput) => {
            if (!activeCwd) return;
            const generation = paneGeneration.current;
            setSaving(true);
            try {
                await client.skillsWrite({
                    workspace: asWorkspaceId(activeCwd),
                    ...input,
                });
                await reload(generation);
                if (generation === paneGeneration.current)
                    // Re-select by the layer the write targeted: the catalog can
                    // hold the same skill name in more than one layer.
                    setSelection({
                        client,
                        activeCwd,
                        viewScope,
                        associatedDir,
                        key: null,
                        name: input.name,
                        layer: input.layer,
                    });
            } finally {
                if (generation === paneGeneration.current) setSaving(false);
            }
        },
        [activeCwd, client, reload, viewScope, associatedDir],
    );

    const deleteSkill = useCallback(
        async (name: string, layer?: EditableLayerRef) => {
            if (!activeCwd) return;
            const generation = paneGeneration.current;
            setSaving(true);
            try {
                await client.skillsDelete({
                    workspace: asWorkspaceId(activeCwd),
                    name,
                    ...(layer ? { layer } : {}),
                });
                await reload(generation);
            } finally {
                if (generation === paneGeneration.current) setSaving(false);
            }
        },
        [activeCwd, client, reload],
    );

    return {
        skills,
        totalCount: scopedSkills.length,
        layerCounts: catalogLayerCounts(
            (viewScope === "effective" ? list.data : effectiveList.data)?.skills ?? [],
        ),
        query,
        setQuery,
        diagnostics: list.data?.diagnostics ?? [],
        skillsError: queryError(list.error)?.message ?? null,
        selectedSkillName,
        selectedSkillKey: known ? catalogEntryKey(known, known.name) : null,
        setSelectedSkillName: (name) =>
            setSelection({
                client,
                activeCwd,
                viewScope,
                associatedDir,
                key: null,
                name,
                layer: undefined,
            }),
        setSelectedSkillKey: (key) => {
            const next = scopedSkills.find((skill) => catalogEntryKey(skill, skill.name) === key);
            setSelection({
                client,
                activeCwd,
                viewScope,
                associatedDir,
                key,
                name: next?.name ?? null,
                layer: undefined,
            });
        },
        skillContent: known ? (content.data?.content ?? "") : "",
        skillFrontmatter: known ? (content.data?.frontmatter ?? {}) : {},
        skillBody: known ? (content.data?.body ?? "") : "",
        skillLayer: known ? content.data?.layer : undefined,
        skillEditable: known ? content.data?.editable : undefined,
        skillContentLoading: Boolean(known) && content.isFetching,
        skillContentError: queryError(content.error)?.message ?? null,
        associatedDirs: list.data?.associatedDirs ?? [],
        saving,
        saveSkill,
        deleteSkill,
    };
}
