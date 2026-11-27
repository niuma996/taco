import {
    asWorkspaceId,
    type ExtensionPendingRestartDetail,
    type ExtensionPendingRestartReason,
    type ExtensionsStatusResult,
} from "@taco-ai/protocol";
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
    // The toggle the user last saved, whatever its scope. The panel reads its
    // own workspace query, which the optimistic cache write does not reach, so
    // the pending list needs this to drop a reason the user just resolved.
    const [savedToggle, setSavedToggle] = useState<Toggle | null>(null);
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
        // Once the server's pending state agrees with the saved toggle, the
        // reason it would have shown is gone; the local copy is redundant.
        setSavedToggle((toggle) => {
            if (!toggle) return null;
            const pending = data.pendingRestart;
            const stillPending =
                pending?.loadedButDisabled.includes(toggle.name) ||
                pending?.disabledButEnabled.includes(toggle.name) ||
                pending?.configuration.includes(toggle.name) ||
                pending?.failed.includes(toggle.name);
            return stillPending ? toggle : null;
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
            } else {
                setSavedToggle({ name, disabled: savedDisabled });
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
            setSavedToggle(null);
            await refreshQueries(queryClient, { queryKey: allPluginsKey });
        } catch (e) {
            failWith(e);
        } finally {
            setExtensionRestarting(false);
            busy.current = false;
        }
    };

    const pending = status.data?.pendingRestart;
    // Count the names the sidecar listed, not every field: `details` repeats
    // the same names with their reasons, and folding it in would count a
    // plugin once per reason.
    const pendingNames = pending
        ? new Set([
              ...pending.loadedButDisabled,
              ...pending.disabledButEnabled,
              ...pending.failed,
              ...pending.configuration,
          ])
        : null;
    const pendingRestartCount = pendingNames?.size ?? legacyPending.size;
    return {
        extensionStatus: status.data ?? null,
        extensionLoading: status.isFetching && !status.data,
        extensionError: actionError ?? queryError(status.error)?.message ?? null,
        saving,
        savedRunToggle,
        savedToggle,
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

/**
 * The pending changes, with an unsaved toggle applied.
 *
 * The toggle is applied here rather than to the cached status: the panel
 * reads its own workspace query, and the optimistic write to the shared
 * cache does not reach it. The same rule the status arrays follow decides
 * the reason — a plugin that runs now and is saved as off waits for a
 * restart, and one that is off now and saved as on waits to come back.
 */
export function pendingDetails(
    status: ExtensionsStatusResult | null | undefined,
    savedToggle?: { name: string; disabled: boolean } | null,
): ExtensionPendingRestartDetail[] | undefined {
    const details = status?.pendingRestart?.details;
    if (!details) return undefined;
    if (!savedToggle || status.runScopedToggles?.includes(savedToggle.name)) return details;
    const { name, disabled } = savedToggle;
    const toggleReason: ExtensionPendingRestartReason | undefined =
        disabled && status?.loaded.some((entry) => entry.name === name)
            ? "disable"
            : !disabled && status?.disabled.includes(name)
              ? "enable"
              : undefined;
    const next = details
        .map((detail) =>
            detail.name === name
                ? {
                      ...detail,
                      reasons: detail.reasons.filter((reason) =>
                          reason !== "enable" && reason !== "disable"
                              ? true
                              : reason === toggleReason,
                      ),
                  }
                : detail,
        )
        .filter((detail) => detail.reasons.length > 0);
    if (!toggleReason) return next;
    const known = next.find((detail) => detail.name === name);
    if (known) {
        if (known.reasons.includes(toggleReason)) return next;
        // A copy: the detail comes from the cached status, which must not be
        // mutated in place.
        return next.map((detail) =>
            detail.name === name
                ? { ...detail, reasons: [...detail.reasons, toggleReason] }
                : detail,
        );
    }
    return [...next, { name, reasons: [toggleReason] }];
}
