import { asWorkspaceId, type ExtensionsStatusResult } from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { applyGlobalConfig, getGlobalConfig } from "../lib/globalConfig.js";
import { queryError, refreshQueries, resourceQueryKey } from "../lib/queries/queryClient";
import { useAutoClearError } from "./primitives/useAutoClearError";

type Toggle = { name: string; disabled: boolean };

export function usePluginsPane(
    client: TacoClient,
    active: boolean,
    activeCwd: string | undefined,
    restartSidecar: () => Promise<void>,
) {
    const queryClient = useQueryClient();
    const queryKey = resourceQueryKey(client, "plugins", activeCwd);
    const allPluginsKey = resourceQueryKey(client, "plugins");
    const status = useQuery({
        retry: false,
        queryKey,
        enabled: active && Boolean(activeCwd),
        queryFn: async ({ signal }) => {
            signal.throwIfAborted();
            try {
                return await client.extensionsStatus({
                    workspace: activeCwd ? asWorkspaceId(activeCwd) : undefined,
                });
            } catch (error) {
                if (error instanceof RpcRemoteError && error.code === "invalid_params") {
                    signal.throwIfAborted();
                    return client.extensionsStatus();
                }
                throw error;
            }
        },
    });
    const [saving, setSaving] = useState<Toggle | null>(null);
    const [savedRunToggle, setSavedRunToggle] = useState<Toggle | null>(null);
    const [toggleError, setToggleError] = useState<{ name: string; message: string } | null>(null);
    const [extensionRestarting, setExtensionRestarting] = useState(false);
    const busy = useRef(false);
    const [legacyPending, setLegacyPending] = useState<ReadonlyMap<string, boolean>>(
        () => new Map(),
    );
    const { error: actionError, fail: failWith, clearError } = useAutoClearError();

    const data = status.data;
    useEffect(() => {
        if (!data) return;
        setSavedRunToggle((toggle) => {
            if (!toggle) return null;
            return data.disabled.includes(toggle.name) === toggle.disabled ? null : toggle;
        });
    }, [data]);

    const toggleExtension = async (name: string, disabled: boolean): Promise<void> => {
        if (busy.current) return;
        busy.current = true;
        setSaving({ name, disabled });
        setToggleError(null);
        clearError();
        try {
            const current = getGlobalConfig().global.disabledExtensions ?? [];
            const next = disabled
                ? [...new Set([...current, name])]
                : current.filter((n) => n !== name);
            const result = await client.settingsWrite({ global: { disabledExtensions: next } });
            applyGlobalConfig(result.global);
            const savedDisabled = (result.global.disabledExtensions ?? []).includes(name);
            await queryClient.cancelQueries({ queryKey: allPluginsKey });
            if (!status.data?.pendingRestart) {
                const changed = savedDisabled !== (status.data?.disabled.includes(name) ?? false);
                setLegacyPending((previous) => {
                    const updated = new Map(previous);
                    if (changed) updated.set(name, savedDisabled);
                    else updated.delete(name);
                    return updated;
                });
            }
            queryClient.setQueriesData<ExtensionsStatusResult>(
                { queryKey: allPluginsKey },
                (data) => withSavedToggle(data, { name, disabled: savedDisabled }),
            );
            if (status.data?.runScopedToggles?.includes(name)) {
                setSavedRunToggle({ name, disabled: savedDisabled });
            }
            void queryClient.invalidateQueries({ queryKey: allPluginsKey });
        } catch (e) {
            setToggleError({ name, message: e instanceof Error ? e.message : String(e) });
        } finally {
            setSaving(null);
            busy.current = false;
        }
    };

    const restartForPlugins = async (): Promise<void> => {
        if (busy.current) return;
        busy.current = true;
        setExtensionRestarting(true);
        clearError();
        try {
            await restartSidecar();
            setLegacyPending(new Map());
            setSavedRunToggle(null);
            await refreshQueries(queryClient, { queryKey: allPluginsKey });
        } catch (e) {
            failWith(e);
        } finally {
            setExtensionRestarting(false);
            busy.current = false;
        }
    };

    const pending = status.data?.pendingRestart;
    const pendingNames = pending ? new Set(Object.values(pending).flat()) : null;
    const pendingRestartCount = pendingNames?.size ?? legacyPending.size;
    return {
        extensionStatus: status.data ?? null,
        extensionLoading: status.isFetching && !status.data,
        extensionError: actionError ?? queryError(status.error)?.message ?? null,
        saving,
        savedRunToggle,
        toggleError,
        legacyPending,
        extensionPendingRestart: pendingRestartCount > 0,
        pendingRestartCount,
        extensionRestarting,
        toggleExtension,
        restartForPlugins,
    };
}

/** Reflect the saved intent before the authoritative status refresh returns. */
function withSavedToggle(data: ExtensionsStatusResult | undefined, { name, disabled }: Toggle) {
    const pending = data?.pendingRestart;
    if (!data || !pending || data.runScopedToggles?.includes(name)) return data;
    const loadedButDisabled = (pending.loadedButDisabled ?? []).filter((n) => n !== name);
    const disabledButEnabled = (pending.disabledButEnabled ?? []).filter((n) => n !== name);
    if (disabled && data.loaded.some((entry) => entry.name === name)) loadedButDisabled.push(name);
    if (!disabled && data.disabled.includes(name)) disabledButEnabled.push(name);
    return {
        ...data,
        pendingRestart: {
            ...pending,
            loadedButDisabled,
            disabledButEnabled,
        },
    };
}
