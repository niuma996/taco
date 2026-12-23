/**
 * AppChatStage — the chat view's provider stack and its right-side panels.
 *
 * `FilePreviewOpenerProvider` → `SubagentProvider` → `AskUserProvider` wrap
 * `ChatPane`; `TaskPanel` and `SubagentPanel` share the right-side slot with
 * `FilesDrawer` (which stays in `App.tsx`, outside the providers). The stage
 * only wires props — every handler is App's, passed down — so extracting it
 * keeps `App.tsx` about state and layout instead of a 200-line prop wall.
 */
import { asWorkspaceId, BOT_CWD_PREFIX, IM_CWD_PREFIX, makeImCwd } from "@taco-ai/protocol";
import type { ComponentProps, Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useState } from "react";
import type { UseChatInputStateResult } from "../hooks/primitives/useChatInputState";
import type { UseAppLifecycleResult } from "../hooks/useAppLifecycle";
import { AskUserProvider } from "../hooks/useAskUser";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import type { UseConversationDraftsResult } from "../hooks/useConversationDrafts";
import type { UseConversationsPaneResult } from "../hooks/useConversationsPane";
import { FilePreviewOpenerProvider } from "../hooks/useFilePreviewOpener";
import type { UseLlmDump } from "../hooks/useLlmDump";
import type { UseRightPanelApi } from "../hooks/useRightPanel";
import type { UseSessionContextInfoApi } from "../hooks/useSessionContextInfo";
import { SubagentProvider } from "../hooks/useSubagent";
import type { UseWorkspacesApi } from "../hooks/useWorkspaces";
import type { useT } from "../i18n/useI18n";
import type { UiMessage } from "../lib/chat/chatUtils";
import { type deriveSubagents, subagentDotState } from "../lib/chat/subagentList";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { ChatPane } from "../views/ChatPane";
import { ChatWorkspaceContext } from "./ChatWorkspaceContext";
import { LlmDumpDock } from "./LlmDumpPanel";
import { SubagentPanel } from "./panels/SubagentPanel";
import { TaskPanel } from "./panels/TaskPanel";
import { SessionCheckpointsPanel } from "./SessionCheckpointsPanel";
import type { ModelOption } from "./settings/ModelPicker";
import { WorkspaceWorktreePicker } from "./WorkspaceWorktreePicker";

export interface AppChatStageProps {
    client: TacoClient;
    wsApi: UseWorkspacesApi;
    rightPanel: UseRightPanelApi;
    drafts: UseConversationDraftsResult;
    chatInput: UseChatInputStateResult;
    t: ReturnType<typeof useT>["t"];
    activeCwd: string;
    activeSid: string | undefined;
    owningWorkspaceCwd: string;
    hiddenWorkspaceCwds: ReadonlySet<string>;
    conversations: UseConversationsPaneResult["conversations"];
    busy: boolean;
    runInFlight: boolean;
    supportsInterruptAndSend: boolean;
    subagentEntries: ReturnType<typeof deriveSubagents>;
    selectedSubSessionId: string | null;
    setSelectedSubSessionId: Dispatch<SetStateAction<string | null>>;
    liveMessagesFor: (subSessionId: string) => UiMessage[];
    historyMessagesFor: (subSessionId: string) => UiMessage[];
    loadSubagentHistory: (subSessionId: string) => Promise<void>;
    openInPanel: (subSessionId: string) => void;
    checkpoints: UseCheckpointsPaneResult;
    contextInfo: UseSessionContextInfoApi & { compacting: boolean };
    globalConfigState: UseAppLifecycleResult["globalConfigState"];
    onCompact: () => void;
    activeModel: ComponentProps<typeof ChatPane>["activeModel"];
    modelOptions: ModelOption[];
    onRefreshModels: () => void;
    textareaRef: RefObject<HTMLTextAreaElement | null>;
    onInputChange: (value: string) => void;
    onSend: ComponentProps<typeof ChatPane>["onSend"];
    onCopySessionId: (sessionId: string) => void;
    onNewSession: (cwd: string) => void;
    worktreeTriggerRef: RefObject<HTMLButtonElement | null>;
    onManageWorktrees: () => void;
    llmDump: UseLlmDump;
    llmDumpEpoch: number;
    onCommandPermission: ComponentProps<typeof ChatPane>["onCommandPermission"];
    topSubBar?: ComponentProps<typeof ChatPane>["topSubBar"];
}

export function AppChatStage(props: AppChatStageProps) {
    const {
        client,
        wsApi,
        rightPanel,
        drafts,
        chatInput,
        t,
        activeCwd,
        activeSid,
        owningWorkspaceCwd,
        hiddenWorkspaceCwds,
        conversations,
        busy,
        runInFlight,
        supportsInterruptAndSend,
        subagentEntries,
        selectedSubSessionId,
        setSelectedSubSessionId,
        liveMessagesFor,
        historyMessagesFor,
        loadSubagentHistory,
        openInPanel,
        checkpoints,
        contextInfo,
        globalConfigState,
        onCompact,
        activeModel,
        modelOptions,
        onRefreshModels,
        textareaRef,
        onInputChange,
        onSend,
        onCopySessionId,
        onNewSession,
        worktreeTriggerRef,
        onManageWorktrees,
        llmDump,
        llmDumpEpoch,
        onCommandPermission,
        topSubBar,
    } = props;
    const [checkpointJump, setCheckpointJump] =
        useState<ComponentProps<typeof ChatPane>["messageJumpRequest"]>(null);
    const locateCheckpointMessage = useCallback(
        (anchorId: string) =>
            new Promise<boolean>((resolve) => {
                setCheckpointJump({ id: anchorId, onSettled: resolve });
            }),
        [],
    );
    const holdSubagentSession = useCallback(
        (subSessionId: string) => {
            if (!activeCwd) return () => {};
            const cwd = activeCwd;
            wsApi.dispatchWs({ type: "PIN_SESSION_CACHE", cwd, sid: subSessionId });
            return () => {
                wsApi.dispatchWs({ type: "UNPIN_SESSION_CACHE", cwd, sid: subSessionId });
            };
        },
        [activeCwd, wsApi.dispatchWs],
    );
    return (
        <FilePreviewOpenerProvider
            cwd={activeCwd}
            sid={activeSid ?? undefined}
            artifactClient={client}
            onOpenFilesDrawer={
                activeCwd.startsWith(IM_CWD_PREFIX) ? undefined : () => rightPanel.show("files")
            }
        >
            <SubagentProvider
                cwd={activeCwd}
                entries={subagentEntries}
                loadSubagentHistory={loadSubagentHistory}
                liveMessagesFor={liveMessagesFor}
                historyMessagesFor={historyMessagesFor}
                openInPanel={openInPanel}
                holdSubagentSession={holdSubagentSession}
            >
                <AskUserProvider
                    cwd={activeCwd}
                    sid={activeSid}
                    dispatchAskUser={wsApi.dispatch}
                    setAskUserAnswers={wsApi.setAskUserAnswers}
                >
                    <ChatPane
                        client={client}
                        topSubBar={topSubBar}
                        worktreePicker={
                            activeCwd &&
                            !activeCwd.startsWith(IM_CWD_PREFIX) &&
                            !activeCwd.startsWith(BOT_CWD_PREFIX) ? (
                                <WorkspaceWorktreePicker
                                    client={client}
                                    cwd={activeCwd}
                                    onSelect={onNewSession}
                                    onManage={onManageWorktrees}
                                    triggerRef={worktreeTriggerRef}
                                />
                            ) : undefined
                        }
                        notify={wsApi.pushNotification}
                        ws={wsApi.activeWs}
                        checkpoints={(checkpoints.data?.checkpoints ?? []).filter(
                            (checkpoint) => checkpoint.sessionId === activeSid,
                        )}
                        onRestoreCheckpoint={checkpoints.restore}
                        checkpointsRestoringId={checkpoints.restoringId}
                        messageJumpRequest={checkpointJump}
                        input={drafts.input}
                        attachments={drafts.attachments}
                        quotes={drafts.quotes}
                        onQuotesChange={drafts.setQuotes}
                        onStageAttachment={(source) =>
                            wsApi.stageAttachment(source, wsApi.composerTarget)
                        }
                        recoveries={drafts.recoveries}
                        onRecoverDraft={drafts.recoverSubmission}
                        onDismissRecovery={drafts.dismissRecovery}
                        busy={busy}
                        runInFlight={runInFlight}
                        queuedItems={
                            activeSid
                                ? (wsApi.activeWs?.sessionStatesById[activeSid]?.queued ?? [])
                                : []
                        }
                        onCancelQueued={(item) => void wsApi.cancelQueued(item.id)}
                        onInterruptAndSendQueued={
                            supportsInterruptAndSend
                                ? async (entryIds) => {
                                      const target = wsApi.composerTarget;
                                      if (target.kind === "session") {
                                          await wsApi.interruptAndSendQueued(entryIds, target);
                                      }
                                  }
                                : undefined
                        }
                        compacting={contextInfo.compacting}
                        contextIndicator={{
                            info: contextInfo.info,
                            loading: contextInfo.loading,
                            compacting: contextInfo.compacting,
                            threshold: globalConfigState.global.compaction?.threshold,
                            onCompact,
                            sessionBusy: runInFlight,
                        }}
                        onInputChange={onInputChange}
                        onAttachmentsChange={drafts.setAttachments}
                        onSend={onSend}
                        onAbort={() => {
                            const target = wsApi.composerTarget;
                            if (target.kind !== "session") return;
                            void wsApi
                                .abortPrompt(target, (discardedQuotes) =>
                                    drafts.restoreQuotes(target, discardedQuotes),
                                )
                                .then((texts) => drafts.restoreTexts(target, texts));
                        }}
                        activeLevel={wsApi.activeLevel}
                        onLevelChange={(next) => void wsApi.setSessionLevel(next)}
                        activeModel={activeModel}
                        onModelChange={(next) =>
                            // The context indicator's window and ratio are
                            // per-model, so a switch invalidates the snapshot.
                            // Refresh after the RPC settles (it resolves even on
                            // failure, which then shows the server's real state).
                            void wsApi.setSessionModel(next).then(() => contextInfo.refresh())
                        }
                        modelOptions={modelOptions}
                        onRefreshModels={onRefreshModels}
                        textareaRef={textareaRef}
                        onEnter={onSend}
                        onCopySessionId={(sid) => void onCopySessionId(sid)}
                        copiedSessionId={chatInput.copiedSessionId}
                        onToggleFiles={() => rightPanel.toggle("files")}
                        filesOpen={rightPanel.panel === "files"}
                        onToggleCheckpoints={
                            activeCwd.startsWith(IM_CWD_PREFIX) ||
                            activeCwd.startsWith(BOT_CWD_PREFIX)
                                ? undefined
                                : () => rightPanel.toggle("checkpoints")
                        }
                        checkpointsOpen={rightPanel.panel === "checkpoints"}
                        onToggleTasks={() => rightPanel.toggle("tasks")}
                        tasksOpen={rightPanel.panel === "tasks"}
                        onToggleSubagents={() => rightPanel.toggle("subagents")}
                        subagentsOpen={rightPanel.panel === "subagents"}
                        subagentDot={subagentDotState(subagentEntries)}
                        onToggleBotConfig={
                            activeCwd?.startsWith(BOT_CWD_PREFIX)
                                ? () => rightPanel.toggle("botConfig")
                                : undefined
                        }
                        botConfigOpen={rightPanel.panel === "botConfig"}
                        onNewSession={() => onNewSession(activeCwd)}
                        newSessionDisabled={
                            !wsApi.activeWs || Boolean(activeCwd?.startsWith(IM_CWD_PREFIX))
                        }
                        isIm={Boolean(activeCwd?.startsWith(IM_CWD_PREFIX))}
                        workspaceContext={
                            <ChatWorkspaceContext
                                cwd={owningWorkspaceCwd}
                                workspaces={wsApi.workspaces}
                                hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                                imChatType={
                                    conversations?.find(
                                        (c) =>
                                            makeImCwd(c.channelId, c.peerId, c.chatId) ===
                                            owningWorkspaceCwd,
                                    )?.chatType
                                }
                                switchable={
                                    !activeSid &&
                                    !activeCwd.startsWith(IM_CWD_PREFIX) &&
                                    !activeCwd.startsWith(BOT_CWD_PREFIX)
                                }
                                onSelect={onNewSession}
                            />
                        }
                        llmDumpDock={
                            <LlmDumpDock
                                key={llmDumpEpoch}
                                entries={llmDump.entries}
                                onClear={llmDump.clear}
                                debugMode={globalConfigState.client.debugMode ?? false}
                            />
                        }
                        onCommandPermission={onCommandPermission}
                    />
                    {activeCwd && activeSid && (
                        <TaskPanel
                            cwd={asWorkspaceId(activeCwd)}
                            sid={activeSid}
                            workspaces={wsApi.workspaces}
                            client={client}
                            dispatchWs={wsApi.dispatchWs}
                            open={rightPanel.panel === "tasks"}
                            onClose={rightPanel.close}
                            resizeHandleProps={rightPanel.resizeHandleProps}
                            resizeLabel={t("rightPanel.resizeHandle")}
                        />
                    )}
                    {/* SubagentPanel mounts inside SubagentProvider (its
                    SubagentDetail consumes useSubagent) and alongside
                    TaskPanel in the chat view — both panels live in the
                    same right-side slot. */}
                    <SubagentPanel
                        entries={subagentEntries}
                        open={rightPanel.panel === "subagents"}
                        selectedSubSessionId={selectedSubSessionId}
                        onSelect={setSelectedSubSessionId}
                        onClose={rightPanel.close}
                        onStopSubagent={(subSessionId) => {
                            void wsApi.abortSubagent(subSessionId);
                        }}
                        resizeHandleProps={rightPanel.resizeHandleProps}
                        resizeLabel={t("rightPanel.resizeHandle")}
                        sessionKey={`${activeCwd}:${activeSid ?? ""}`}
                    />
                    {rightPanel.panel === "checkpoints" && (
                        <SessionCheckpointsPanel
                            key={`${activeCwd}:${activeSid ?? "none"}`}
                            workspaceCwd={activeCwd}
                            activeSessionId={activeSid}
                            runInFlight={runInFlight}
                            checkpoints={checkpoints}
                            onLocateMessage={locateCheckpointMessage}
                            onClose={rightPanel.close}
                            resizeHandleProps={rightPanel.resizeHandleProps}
                            resizeLabel={t("rightPanel.resizeHandle")}
                        />
                    )}
                </AskUserProvider>
            </SubagentProvider>
        </FilePreviewOpenerProvider>
    );
}
