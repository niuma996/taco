/**
 * AppConfigModal — App-level wiring for the unified Configuration Center modal.
 * App owns state (useConfigModalState) and page data; this component wires shell props, IM-target load/error state, and renderSection into ConfigModalContent.
 */
import type { ComponentProps } from "react";
import type { ConfigModalState } from "../hooks/useConfigModalState";
import type { UseWorkspacesApi } from "../hooks/useWorkspaces";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import type { WorkspaceMode } from "../lib/conversationMode";
import { ConfigModal } from "./configuration/ConfigModal";
import { ConfigModalContent } from "./configuration/ConfigModalContent";

type ContentProps = ComponentProps<typeof ConfigModalContent>;

export interface AppConfigModalProps
    extends Omit<
        ContentProps,
        "section" | "modalState" | "client" | "workspaces" | "hasRunningTasks"
    > {
    client: TacoClient;
    configModal: ConfigModalState;
    outerMode: WorkspaceMode;
    outerTargetLabel: string;
    hasUpdateBadge: boolean;
    hasUnsavedChanges: boolean;
    onDiscardUnsaved: () => void;
    onManageAssociations: (cwd: string) => void;
    workspaces: UseWorkspacesApi["workspaces"];
}

export function AppConfigModal({
    client,
    configModal,
    outerMode,
    outerTargetLabel,
    hasUpdateBadge,
    hasUnsavedChanges,
    onDiscardUnsaved,
    onManageAssociations,
    workspaces,
    conversations,
    conversationsLoading,
    conversationsError,
    onRetryTargets,
    ...content
}: AppConfigModalProps) {
    // Only the IM scope shows a target list, so only it can be "still loading"
    // or failed; every other scope would flash a spinner it never resolves.
    const targetsLoading =
        configModal.modalMode === "im" &&
        (conversationsLoading || (conversations === null && !conversationsError));
    const hasRunningTasks = Object.values(workspaces).some((workspace) =>
        Object.values(workspace.sessionStatesById).some((session) => session.pending),
    );
    return (
        <ConfigModal
            state={configModal}
            outerMode={outerMode}
            outerTargetLabel={outerTargetLabel}
            hasUpdateBadge={hasUpdateBadge}
            hasUnsavedChanges={hasUnsavedChanges}
            onDiscardUnsaved={onDiscardUnsaved}
            targetsLoading={targetsLoading}
            targetsError={configModal.modalMode === "im" ? conversationsError : null}
            onRetryTargets={onRetryTargets}
            onManageAssociations={onManageAssociations}
            renderSection={(section) => (
                <ConfigModalContent
                    section={section}
                    modalState={configModal}
                    client={client}
                    workspaces={workspaces}
                    conversations={conversations}
                    conversationsLoading={conversationsLoading}
                    conversationsError={conversationsError}
                    hasRunningTasks={hasRunningTasks}
                    onRetryTargets={onRetryTargets}
                    {...content}
                />
            )}
        />
    );
}
