import { useQueryClient } from "@tanstack/react-query";
import { usePluginsPane } from "../../hooks/usePluginsPane";
import type { TacoClient } from "../../lib/clients/tacoClient";
import { refreshQueries, resourceQueryKey } from "../../lib/queries/queryClient";
import { PluginsPane } from "../../views/PluginsPane";

export interface ConfigurationPluginsControllerProps {
    active: boolean;
    client: TacoClient;
    activeCwd: string | undefined;
    restartSidecar: () => Promise<void>;
    hasRunningTasks?: boolean;
}

export function ConfigurationPluginsController({
    active,
    client,
    activeCwd,
    restartSidecar,
    hasRunningTasks,
}: ConfigurationPluginsControllerProps) {
    const queryClient = useQueryClient();
    const plugins = usePluginsPane(client, active, activeCwd, restartSidecar);

    if (!active) return null;
    return (
        <PluginsPane
            settings={{
                client,
                onSaved: () =>
                    refreshQueries(queryClient, { queryKey: resourceQueryKey(client, "plugins") }),
            }}
            status={plugins.extensionStatus}
            loading={plugins.extensionLoading}
            error={plugins.extensionError}
            saving={plugins.saving}
            savedRunToggle={plugins.savedRunToggle}
            savedToggle={plugins.savedToggle}
            toggleError={plugins.toggleError}
            legacyPending={plugins.legacyPending}
            hasRunningTasks={hasRunningTasks}
            onToggle={(name, nextDisabled) => void plugins.toggleExtension(name, nextDisabled)}
            pendingRestartCount={plugins.pendingRestartCount}
            restarting={plugins.extensionRestarting}
            onRestart={() => void plugins.restartForPlugins()}
        />
    );
}
