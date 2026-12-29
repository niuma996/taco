import {
    type AcpAgentConfig,
    type AgentEntry,
    type AgentRuntime,
    type AgentsContentResult,
    type AgentsRuntimeStatusResult,
    asWorkspaceId,
    type ClaudeCodePermissionMode,
    type CodexAgentConfig,
    type EditableLayerRef,
    type LayerRef,
} from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import {
    type ConfigurationScope,
    catalogEntryKey,
    catalogLayerCounts,
    entryInScope,
    entryLayer,
    filterAgentScope,
    layerFilterFor,
} from "../lib/configurationScope";
import { agentsListQuery } from "../lib/queries/agentsQueries";
import { queryError, refreshQueries, resourceQueryKey } from "../lib/queries/queryClient";
import { useAutoClearError } from "./primitives/useAutoClearError";

export interface AgentSaveInput {
    /** The layer the write targets; the associated variant pins its directory. */
    layer: EditableLayerRef;
    agentType: string;
    description: string;
    whenToUse?: string;
    runtime: AgentRuntime;
    maxTurns: number;
    timeoutMinutes?: number;
    systemPrompt: string;
    tools?: string[];
    permissionMode?: ClaudeCodePermissionMode;
    cwd?: string;
    codex?: CodexAgentConfig;
    acp?: AcpAgentConfig;
}

export interface UseAgentsPaneResult {
    agents: AgentEntry[];
    layerCounts: Record<ConfigurationScope, number>;
    globalAgentTypes: string[];
    cwdChoices: string[];
    /** The associated directories the user granted the `agents` layer to. */
    associatedDirs: string[];
    agentsError: string | null;
    selectedAgentType: string | null;
    selectedAgentKey: string | null;
    setSelectedAgentType: (type: string | null) => void;
    setSelectedAgentKey: (key: string | null) => void;
    agentContent: AgentsContentResult | null;
    agentContentLoading: boolean;
    agentContentError: string | null;
    agentSaving: boolean;
    codexRuntimeStatus: AgentsRuntimeStatusResult | null;
    codexStatusLoading: boolean;
    codexInstalling: boolean;
    codexInstallError: string | null;
    refreshCodexRuntime: () => Promise<void>;
    installCodexRuntime: () => Promise<void>;
    saveAgent: (
        input: AgentSaveInput,
        previousAgentType?: string,
        previousLayer?: EditableLayerRef,
    ) => Promise<void>;
    deleteAgent: (agentType: string, layer?: EditableLayerRef) => Promise<void>;
}

/** Loads the selected target/layer and owns scope-correct agent mutations. */
export function useAgentsPane(
    client: TacoClient,
    active: boolean,
    activeCwd: string | undefined,
    viewScope: ConfigurationScope = "effective",
    associatedDir?: string,
): UseAgentsPaneResult {
    const queryClient = useQueryClient();
    const enabled = active && !!activeCwd;
    const [selection, setSelection] = useState<{
        key: string | null;
        type: string | null;
        /** The layer a write targeted, so a same-name entry keeps its identity. */
        layer?: LayerRef;
    }>({ key: null, type: null });
    const [agentSaving, setAgentSaving] = useState(false);
    const [codexInstalling, setCodexInstalling] = useState(false);
    const [codexInstallError, setCodexInstallError] = useState<string | null>(null);
    const {
        error: agentsError,
        fail: failAgentsList,
        clearError: clearAgentsError,
    } = useAutoClearError();
    // A mutation must not revive an earlier target/layer, even after navigating back to it.
    const paneGeneration = useRef(0);
    const listQuery = (
        scope: ConfigurationScope,
        enabled: boolean,
        dir: string | undefined = undefined,
    ) => {
        // The compatibility directories are not a server-side layer, so that
        // view reads the effective catalog and filters it here.
        const serverScope = scope === "compat" ? "effective" : scope;
        if (serverScope === "effective" && dir === undefined) {
            return {
                ...agentsListQuery(client, activeCwd),
                enabled: enabled && Boolean(activeCwd),
                staleTime: 0,
            };
        }
        return {
            queryKey: resourceQueryKey(
                client,
                "agents",
                activeCwd,
                serverScope,
                ...(dir === undefined ? [] : [dir]),
            ),
            enabled,
            retry: false,
            queryFn: ({ signal }: { signal: AbortSignal }) => {
                signal.throwIfAborted();
                const layer = layerFilterFor(serverScope, dir);
                return client.agentsList({
                    workspace: asWorkspaceId(activeCwd as string),
                    ...(layer ? { layer } : {}),
                });
            },
        };
    };
    const catalog = useQuery(
        listQuery(viewScope, enabled, viewScope === "associated" ? associatedDir : undefined),
    );
    const effectiveCatalog = useQuery(listQuery("effective", enabled && viewScope !== "effective"));
    const global = useQuery(listQuery("global", enabled && viewScope === "workspace"));
    const agents = useMemo(
        () => filterAgentScope(catalog.data?.agents ?? [], viewScope, associatedDir),
        [catalog.data, viewScope, associatedDir],
    );
    // Two layers can hold an agent of the same name; the layer a write
    // targeted decides which one the selection means.
    const selectedLayer = selection.layer;
    const named = agents.filter((agent) => agent.agentType === selection.type);
    const inLayer =
        selectedLayer === undefined
            ? undefined
            : named.find((agent) => entryInScope(agent, selectedLayer));
    const selected =
        agents.find((agent) => catalogEntryKey(agent, agent.agentType) === selection.key) ??
        inLayer ??
        named[0];
    const layer = entryLayer(selected);
    const content = useQuery({
        queryKey: resourceQueryKey(
            client,
            "agent-content",
            activeCwd,
            viewScope,
            selected?.agentType,
            layer?.layer,
            layer?.layer === "associated" ? layer.associatedDir : undefined,
            selected?.filePath,
        ),
        enabled: enabled && !!selected,
        retry: false,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.agentsContent({
                workspace: asWorkspaceId(activeCwd as string),
                agentType: selected?.agentType as string,
                ...(selected?.layer ? { layer: selected.layer } : {}),
            });
        },
    });
    const runtime = useQuery({
        queryKey: resourceQueryKey(client, "agent-runtime", "codex"),
        enabled: active,
        retry: false,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.agentsRuntimeStatus({ runtime: "codex" });
        },
    });

    // biome-ignore lint/correctness/useExhaustiveDependencies: each pane identity transition invalidates mutation ownership.
    useEffect(() => {
        paneGeneration.current += 1;
        setAgentSaving(false);
        setSelection({ key: null, type: null });
        clearAgentsError();
        return () => {
            paneGeneration.current += 1;
        };
    }, [active, activeCwd, viewScope, associatedDir, client, clearAgentsError]);

    useEffect(() => {
        if (!enabled) return;
        setSelection((previous) => {
            if (
                previous.key !== null &&
                agents.some((agent) => catalogEntryKey(agent, agent.agentType) === previous.key)
            ) {
                return previous;
            }
            const layer = previous.layer;
            const named = agents.filter((agent) => agent.agentType === previous.type);
            const inLayer =
                layer === undefined ? undefined : named.find((agent) => entryInScope(agent, layer));
            const next = inLayer ?? named[0] ?? agents[0];
            if (!next)
                return previous.key === null && previous.type === null
                    ? previous
                    : { key: null, type: null };
            return {
                key: catalogEntryKey(next, next.agentType),
                type: next.agentType,
                ...(layer ? { layer } : {}),
            };
        });
    }, [enabled, agents]);

    useEffect(() => {
        if (enabled && (catalog.error || (viewScope === "workspace" && global.error))) {
            failAgentsList(catalog.error ?? global.error);
        }
    }, [enabled, viewScope, catalog.error, global.error, failAgentsList]);

    const refreshCodexRuntime = useCallback(async () => {
        setCodexInstallError(null);
        await refreshQueries(queryClient, { queryKey: resourceQueryKey(client, "agent-runtime") });
    }, [client, queryClient]);

    const installCodexRuntime = useCallback(async () => {
        if (codexInstalling) return;
        setCodexInstalling(true);
        setCodexInstallError(null);
        try {
            await client.agentsInstallRuntime({ runtime: "codex" });
            await refreshCodexRuntime();
        } catch (error) {
            setCodexInstallError(error instanceof Error ? error.message : String(error));
        } finally {
            setCodexInstalling(false);
        }
    }, [client, codexInstalling, refreshCodexRuntime]);

    const reload = useCallback(
        async (generation: number, agentTypes: string[], globalWrite: boolean) => {
            const prefix = resourceQueryKey(client, "agents");
            const predicate = ({ queryKey: key }: { queryKey: readonly unknown[] }) => {
                if (key[0] !== prefix[0] || key[1] !== prefix[1]) return false;
                if (key[2] !== "agents" && key[2] !== "agent-content") return false;
                if (key[4] === "builtin") return false;
                const affected =
                    key[3] === activeCwd ||
                    (globalWrite && (key[4] === "global" || key[4] === "effective"));
                return affected && (key[2] === "agents" || agentTypes.includes(key[5] as string));
            };
            const current = () => generation === paneGeneration.current;
            // Hidden completions mark caches stale without interrupting the current reader.
            await queryClient.cancelQueries({ predicate, type: current() ? "all" : "inactive" });
            await queryClient.invalidateQueries(
                { predicate, refetchType: current() ? "active" : "none" },
                { cancelRefetch: false },
            );
        },
        [activeCwd, client, queryClient],
    );

    const saveAgent = useCallback(
        async (
            input: AgentSaveInput,
            previousAgentType?: string,
            previousLayer?: EditableLayerRef,
        ) => {
            if (!activeCwd) return;
            const generation = paneGeneration.current;
            setAgentSaving(true);
            try {
                await client.agentsWrite({
                    workspace: asWorkspaceId(activeCwd),
                    ...input,
                    ...(previousAgentType !== undefined ? { previousAgentType } : {}),
                    ...(previousLayer !== undefined ? { previousLayer } : {}),
                });
                await reload(
                    generation,
                    [input.agentType, previousAgentType ?? input.agentType],
                    input.layer.layer === "global" || previousLayer?.layer === "global",
                );
                if (generation === paneGeneration.current) {
                    // Re-select by the layer the write targeted: the catalog can
                    // hold the same agent type in more than one layer.
                    setSelection({
                        key: null,
                        type: input.agentType,
                        layer: input.layer,
                    });
                }
            } finally {
                if (generation === paneGeneration.current) setAgentSaving(false);
            }
        },
        [activeCwd, client, reload],
    );

    const deleteAgent = useCallback(
        async (agentType: string, layer?: EditableLayerRef) => {
            if (!activeCwd) return;
            const generation = paneGeneration.current;
            setAgentSaving(true);
            try {
                await client.agentsDelete({
                    workspace: asWorkspaceId(activeCwd),
                    agentType,
                    ...(layer ? { layer } : {}),
                });
                await reload(generation, [agentType], layer?.layer !== "workspace");
            } finally {
                if (generation === paneGeneration.current) setAgentSaving(false);
            }
        },
        [activeCwd, client, reload],
    );

    return {
        agents,
        layerCounts: catalogLayerCounts(
            (viewScope === "effective" ? catalog.data : effectiveCatalog.data)?.agents ?? [],
        ),
        globalAgentTypes: ((viewScope === "workspace" ? global.data : catalog.data)?.agents ?? [])
            .filter((agent) => entryLayer(agent)?.layer === "global")
            .map((agent) => agent.agentType),
        cwdChoices: catalog.data?.cwdChoices ?? [],
        associatedDirs: catalog.data?.associatedDirs ?? [],
        agentsError,
        selectedAgentType: selected?.agentType ?? null,
        selectedAgentKey: selected ? catalogEntryKey(selected, selected.agentType) : null,
        setSelectedAgentType: (type) => setSelection({ key: null, type }),
        setSelectedAgentKey: (key) => {
            const next = agents.find((agent) => catalogEntryKey(agent, agent.agentType) === key);
            setSelection({ key, type: next?.agentType ?? null });
        },
        agentContent: content.data ?? null,
        agentContentLoading: content.isFetching,
        agentContentError: queryError(content.error)?.message ?? null,
        agentSaving,
        codexRuntimeStatus: runtime.data ?? null,
        codexStatusLoading: runtime.isFetching,
        codexInstalling,
        codexInstallError: codexInstallError ?? queryError(runtime.error)?.message ?? null,
        refreshCodexRuntime,
        installCodexRuntime,
        saveAgent,
        deleteAgent,
    };
}
