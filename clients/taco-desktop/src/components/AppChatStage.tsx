/**
 * AppChatStage — the chat view's provider stack, chat-scoped controllers, and
 * right-side panels.
 *
 * Owns chat-only state (checkpoints, session context info & compaction toasts,
 * subagent panel selection & auto-open, composer textarea sizing/submission)
 * so high-frequency chat updates and panel state do not re-render the top-level
 * App shell.
 */

import {
    asSessionId,
    asWorkspaceId,
    BOT_CWD_PREFIX,
    ErrorCodes,
    IM_CWD_PREFIX,
    makeImCwd,
    RPC,
} from "@taco-ai/protocol";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { ComponentProps, RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { UseChatInputStateResult } from "../hooks/primitives/useChatInputState";
import { useStableCallback } from "../hooks/primitives/useStableCallback";
import type { UseAppLifecycleResult } from "../hooks/useAppLifecycle";
import { AskUserProvider } from "../hooks/useAskUser";
import { useCheckpointsPane } from "../hooks/useCheckpointsPane";
import type { UseConversationDraftsResult } from "../hooks/useConversationDrafts";
import type { UseConversationsPaneResult } from "../hooks/useConversationsPane";
import { FilePreviewOpenerProvider } from "../hooks/useFilePreviewOpener";
import type { UseLlmDump } from "../hooks/useLlmDump";
import type { UseRightPanelApi } from "../hooks/useRightPanel";
import { useRightPanelAutoOpen } from "../hooks/useRightPanelAutoOpen";
import { useSessionContextInfo } from "../hooks/useSessionContextInfo";
import { SubagentProvider } from "../hooks/useSubagent";
import type { UseWorkspacesApi } from "../hooks/useWorkspaces";
import type { useT } from "../i18n/useI18n";
import { useUiLanguage } from "../i18n/useI18n";
import type { UiMessage } from "../lib/chat/chatUtils";
import { runForkMessageFlow } from "../lib/chat/forkMessageDraft";
import { getSessionState, type SessionState } from "../lib/chat/sessionState";
import { createSubagentSelector, subagentDotState } from "../lib/chat/subagentList";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { writeToClipboard } from "../lib/clipboard";
import type { WorkspaceMode } from "../lib/conversationMode";
import { defaultModelForNewSession } from "../lib/globalConfig";
import { ChatPane } from "../views/ChatPane";
import { ChatWorkspaceContext } from "./ChatWorkspaceContext";
import { LlmDumpDock } from "./LlmDumpPanel";
import { SubagentPanel } from "./panels/SubagentPanel";
import { TaskPanel } from "./panels/TaskPanel";
import { SessionCheckpointsPanel } from "./SessionCheckpointsPanel";
import type { ModelOption } from "./settings/ModelPicker";
import { WorkspaceWorktreePicker } from "./WorkspaceWorktreePicker";

const EMPTY_MESSAGES: UiMessage[] = [];
const EMPTY_BACKGROUND_SUBAGENTS: SessionState["backgroundSubagents"] = {};
const EMPTY_BACKGROUND_RUN_IDS: SessionState["backgroundRunIds"] = {};

export interface AppChatStageProps {
    client: TacoClient;
    wsApi: UseWorkspacesApi;
    rightPanel: UseRightPanelApi;
    drafts: UseConversationDraftsResult;
    chatInput: UseChatInputStateResult;
    t: ReturnType<typeof useT>["t"];
    conversationMode: WorkspaceMode;
    activeCwd: string;
    activeSid: string | undefined;
    owningWorkspaceCwd: string;
    hiddenWorkspaceCwds: ReadonlySet<string>;
    conversations: UseConversationsPaneResult["conversations"];
    globalConfigState: UseAppLifecycleResult["globalConfigState"];
    modelOptions: ModelOption[];
    onRefreshModels: () => void;
    contextRefreshEpoch: number;
    onNewSession: (cwd: string) => void;
    worktreeTriggerRef: RefObject<HTMLButtonElement | null>;
    onManageWorktrees: () => void;
    llmDump: UseLlmDump;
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
        conversationMode,
        activeCwd,
        activeSid,
        owningWorkspaceCwd,
        hiddenWorkspaceCwds,
        conversations,
        globalConfigState,
        modelOptions,
        onRefreshModels,
        contextRefreshEpoch,
        onNewSession,
        worktreeTriggerRef,
        onManageWorktrees,
        llmDump,
        onCommandPermission,
        topSubBar,
    } = props;

    const { activeWs: ws, activeModel, pushNotification, loadSubagentHistory } = wsApi;
    const { setInput, setAttachments, setQuotes } = drafts;
    const { setCopiedSessionId } = chatInput;
    const uiLocale = useUiLanguage();
    const [forkingSession, setForkingSession] = useState(false);
    const forkingRef = useRef(false);
    const supportsSessionFork = useSyncExternalStore(
        useCallback((listener: () => void) => client.onConnectionReady(listener), [client]),
        useCallback(
            () => client.getServerCapabilities()?.methods.includes(RPC.sessionFork) ?? false,
            [client],
        ),
    );
    const canForkSession =
        supportsSessionFork &&
        Boolean(
            activeCwd &&
                activeSid &&
                !activeCwd.startsWith(IM_CWD_PREFIX) &&
                !activeCwd.startsWith(BOT_CWD_PREFIX) &&
                !activeCwd.startsWith("botgroup://"),
        );

    const supportsInterruptAndSend = useSyncExternalStore(
        useCallback((listener: () => void) => client.onConnectionReady(listener), [client]),
        useCallback(
            () =>
                client
                    .getServerCapabilities()
                    ?.methods.includes(RPC.sessionInterruptAndSendQueued) ?? false,
            [client],
        ),
    );

    const activeRuntime = activeSid ? getSessionState(ws, activeSid) : undefined;
    const messages = activeRuntime?.messages ?? EMPTY_MESSAGES;
    const backgroundSubagents = activeRuntime?.backgroundSubagents ?? EMPTY_BACKGROUND_SUBAGENTS;
    const backgroundRunIds = activeRuntime?.backgroundRunIds ?? EMPTY_BACKGROUND_RUN_IDS;
    const runInFlight = Boolean(activeSid && activeRuntime?.pending);
    const busy =
        runInFlight ||
        (activeRuntime !== undefined && Object.keys(activeRuntime.agentToolPending).length > 0);

    const liveContextInfo = useSessionContextInfo(client, activeCwd, activeSid);
    const operationCompacting =
        activeRuntime?.sync === "current" && activeRuntime.operation?.kind === "compaction";
    const contextInfo = useMemo(
        () => ({
            info: liveContextInfo.info,
            loading: liveContextInfo.loading,
            compacting: liveContextInfo.compacting || operationCompacting,
            lastCompactionFinished: liveContextInfo.lastCompactionFinished,
            clearCompactionToast: liveContextInfo.clearCompactionToast,
            refresh: liveContextInfo.refresh,
        }),
        [
            liveContextInfo.info,
            liveContextInfo.loading,
            liveContextInfo.compacting,
            operationCompacting,
            liveContextInfo.lastCompactionFinished,
            liveContextInfo.clearCompactionToast,
            liveContextInfo.refresh,
        ],
    );

    const prevContextRefreshEpochRef = useRef(contextRefreshEpoch);
    useEffect(() => {
        if (prevContextRefreshEpochRef.current === contextRefreshEpoch) return;
        prevContextRefreshEpochRef.current = contextRefreshEpoch;
        void contextInfo.refresh();
    }, [contextRefreshEpoch, contextInfo.refresh]);

    const compactSession = useCallback(() => {
        if (!activeCwd || !activeSid) return;
        void client
            .sessionCompact({
                workspace: asWorkspaceId(activeCwd),
                sessionId: asSessionId(activeSid),
            })
            .catch((e: unknown) => {
                if ((e as { code?: string } | null)?.code === ErrorCodes.InvalidState) {
                    pushNotification(t("context.compactFailedNotAttached"));
                    return;
                }
                console.error("[taco] sessionCompact failed:", e);
            });
    }, [activeCwd, activeSid, client, pushNotification, t]);

    const lastReportedCompactionIdRef = useRef<number | undefined>(undefined);
    useEffect(() => {
        const tagged = contextInfo.lastCompactionFinished;
        if (!tagged) return;
        if (lastReportedCompactionIdRef.current === tagged.id) return;
        lastReportedCompactionIdRef.current = tagged.id;

        const finished = tagged.result;
        if (finished.failed && !finished.silent) {
            const seconds = (finished.durationMs / 1000).toFixed(1);
            const REASON_KEYS: Record<string, string> = {
                aborted: "context.compactFailedAborted",
                timeout: "context.compactFailedTimeout",
                cancelled: "context.compactFailedCancelled",
                busy: "context.compactFailedBusy",
                nothing: "context.compactFailedNothing",
            };
            const reasonKey = finished.reason ? REASON_KEYS[finished.reason] : undefined;
            const headline = reasonKey ? t(reasonKey) : t("context.compactFailed");
            const detail =
                !reasonKey && finished.failureMessage ? `: ${finished.failureMessage}` : "";
            pushNotification(`${headline}${detail} (${seconds}s)`);
        }
        void contextInfo.refresh();
        contextInfo.clearCompactionToast();
    }, [
        contextInfo.lastCompactionFinished,
        pushNotification,
        t,
        contextInfo.refresh,
        contextInfo.clearCompactionToast,
    ]);

    const defaultModel = defaultModelForNewSession(globalConfigState.global);
    const sessionModel = contextInfo.info?.modelId
        ? { provider: contextInfo.info.provider, id: contextInfo.info.modelId }
        : null;
    const activeModelWithFallback =
        activeModel ??
        sessionModel ??
        (defaultModel ? { provider: defaultModel.provider, id: defaultModel.id } : null) ??
        modelOptions[0] ??
        null;

    const [selectedSubSessionId, setSelectedSubSessionId] = useState<string | null>(null);
    const selectSubagentsRef = useRef<ReturnType<typeof createSubagentSelector> | null>(null);
    if (selectSubagentsRef.current === null) {
        selectSubagentsRef.current = createSubagentSelector();
    }
    const subagentEntries = selectSubagentsRef.current(
        activeRuntime?.subagentInputVersion ?? 0,
        messages,
        backgroundSubagents,
        backgroundRunIds,
    );

    // Drop selection when the session or workspace changes so returning never
    // re-selects a stale child belonging to the previous session.
    const sessionKey = activeCwd && activeSid ? `${activeCwd} ${activeSid}` : null;
    const prevSubagentSessionKeyRef = useRef<string | null>(sessionKey);
    useEffect(() => {
        if (prevSubagentSessionKeyRef.current === sessionKey) return;
        prevSubagentSessionKeyRef.current = sessionKey;
        setSelectedSubSessionId(null);
    }, [sessionKey]);

    const sessionStatesById = ws?.sessionStatesById;
    const liveMessagesFor = useCallback(
        (subSessionId: string) => sessionStatesById?.[subSessionId]?.messages ?? EMPTY_MESSAGES,
        [sessionStatesById],
    );
    const historyMessagesFor = useCallback(
        (subSessionId: string) => {
            const session = sessionStatesById?.[subSessionId];
            return session?.historyLoaded ? session.messages : EMPTY_MESSAGES;
        },
        [sessionStatesById],
    );
    const stableLoadSubagentHistory = useStableCallback(loadSubagentHistory);
    const openInPanel = useCallback(
        (subSessionId: string) => {
            rightPanel.show("subagents");
            setSelectedSubSessionId(subSessionId);
        },
        [rightPanel.show],
    );

    const showTasksPanel = useCallback(() => rightPanel.show("tasks"), [rightPanel.show]);
    useRightPanelAutoOpen({
        sessionKey,
        runInFlight,
        subagentEntries,
        activeTaskListId:
            (activeSid && ws?.sessionStatesById[activeSid]?.taskSnapshot?.active?.id) || null,
        showTasks: showTasksPanel,
        showSubagent: openInPanel,
    });

    const checkpointsActive = conversationMode === "workspace" && Boolean(activeCwd && activeSid);
    const checkpoints = useCheckpointsPane(
        client,
        checkpointsActive,
        activeCwd,
        activeSid,
        pushNotification,
    );
    useEffect(() => {
        if (conversationMode === "workspace" && activeSid && !runInFlight) checkpoints.refresh();
    }, [conversationMode, activeSid, runInFlight, checkpoints.refresh]);

    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const autoResizeTextarea = useCallback(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = `${el.scrollHeight}px`;
    }, []);

    const handleInputChange = useCallback(
        (value: string) => {
            setInput(value);
            autoResizeTextarea();
        },
        [setInput, autoResizeTextarea],
    );

    const copySessionId = useCallback(
        async (sessionId: string): Promise<void> => {
            try {
                if (!(await writeToClipboard(sessionId))) {
                    throw new Error("clipboard access was denied");
                }
                setCopiedSessionId(sessionId);
                window.setTimeout(() => {
                    setCopiedSessionId((cur: string | null) => (cur === sessionId ? null : cur));
                }, 1200);
            } catch (err) {
                console.error("[taco] copy session id failed", err);
                pushNotification(`Copy failed: ${(err as Error).message}`);
            }
        },
        [pushNotification, setCopiedSessionId],
    );

    const submitComposer = useCallback(async (): Promise<void> => {
        const snapshot = drafts.beginSubmission();
        if (
            !snapshot ||
            (!snapshot.input.trim() &&
                snapshot.attachments.length === 0 &&
                snapshot.quotes.length === 0)
        ) {
            if (snapshot) drafts.completeSubmission(snapshot, false);
            return;
        }
        setInput("");
        setAttachments([]);
        setQuotes([]);
        if (textareaRef.current) textareaRef.current.style.height = "auto";
        const outcome = await wsApi.submitPrompt(
            snapshot.target,
            snapshot.input,
            undefined,
            snapshot.attachments,
            runInFlight,
            snapshot.quotes,
        );
        drafts.completeSubmission(
            snapshot,
            outcome === "unknown" ? "unknown" : outcome === "accepted",
        );
    }, [drafts, runInFlight, setAttachments, setInput, setQuotes, wsApi]);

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

    const handleForkMessage = useStableCallback(async (message: UiMessage) => {
        if (
            forkingRef.current ||
            !canForkSession ||
            !activeCwd ||
            !activeSid ||
            (message.kind !== "user" && message.kind !== "assistant") ||
            !message.entryId
        ) {
            return;
        }
        forkingRef.current = true;
        setForkingSession(true);
        try {
            const { attached, skippedAttachment } = await runForkMessageFlow({
                cwd: activeCwd,
                sourceSessionId: activeSid,
                message,
                entryId: message.entryId,
                uiLocale,
                captureNavigationGuard: () => wsApi.captureNavigationGuard(activeCwd, activeSid),
                forkSession: wsApi.forkSession,
                stageAttachment: wsApi.stageAttachment,
                toPreviewUrl: convertFileSrc,
                seedDraft: drafts.seedDraft,
                attachSession: wsApi.attachSession,
            });
            if (skippedAttachment) {
                pushNotification(t("message.forkAttachmentUnavailable"));
            }
            if (attached) {
                pushNotification(t("message.forkedSuccess"));
                if (message.kind === "user") {
                    requestAnimationFrame(() => textareaRef.current?.focus());
                }
            }
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error("[taco] sessionFork failed", activeCwd, activeSid, err);
            pushNotification(t("message.forkFailed", { error: msg }));
        } finally {
            forkingRef.current = false;
            setForkingSession(false);
        }
    });
    const stableOnForkMessage = useStableCallback((message: UiMessage) => {
        void handleForkMessage(message);
    });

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
                loadSubagentHistory={stableLoadSubagentHistory}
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
                        notify={pushNotification}
                        ws={ws}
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
                        onForkMessage={canForkSession ? stableOnForkMessage : undefined}
                        forkingMessage={forkingSession}
                        onStageAttachment={(source) =>
                            wsApi.stageAttachment(source, wsApi.composerTarget)
                        }
                        recoveries={drafts.recoveries}
                        onRecoverDraft={drafts.recoverSubmission}
                        onDismissRecovery={drafts.dismissRecovery}
                        busy={busy}
                        runInFlight={runInFlight}
                        queuedItems={
                            activeSid ? (ws?.sessionStatesById[activeSid]?.queued ?? []) : []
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
                            onCompact: compactSession,
                            sessionBusy: runInFlight,
                        }}
                        onInputChange={handleInputChange}
                        onAttachmentsChange={setAttachments}
                        onSend={submitComposer}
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
                        activeModel={activeModelWithFallback}
                        onModelChange={(next) =>
                            // Context window and ratio are per-model; refresh after the RPC
                            // settles (it resolves even on failure, showing real server state).
                            void wsApi.setSessionModel(next).then(() => contextInfo.refresh())
                        }
                        modelOptions={modelOptions}
                        onRefreshModels={onRefreshModels}
                        textareaRef={textareaRef}
                        onEnter={submitComposer}
                        onCopySessionId={(sid) => void copySessionId(sid)}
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
                        newSessionDisabled={!ws || Boolean(activeCwd?.startsWith(IM_CWD_PREFIX))}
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
                                key={llmDump.epoch}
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
