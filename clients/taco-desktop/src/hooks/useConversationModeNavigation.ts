/**
 * useConversationModeNavigation — single coordinator for cross-mode switches
 * (workspace / im / bot), cold-start `startupMode` landing, channel filter
 * reset, and retryable error states. Background refreshes and arriving messages
 * never trigger re-selection.
 */

import {
    BOT_CWD_PREFIX,
    IM_CWD_PREFIX,
    type ImConversationEntry,
    makeBotCwd,
    makeImCwd,
    type SupportedLocale,
} from "@taco-ai/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchLegacyBotDmActivity, pickMostActiveBot } from "../lib/botNavigation";
import type { WorkspaceState } from "../lib/chat/workspaceReducer";
import type { TacoClient } from "../lib/clients/tacoClient";
import type { WorkspaceMode } from "../lib/conversationMode";
import type { BotDmActivitySnapshot } from "./useBotCluster";

interface ModeNavState {
    readonly mode: WorkspaceMode;
    readonly status: "idle" | "resolving" | "error";
    readonly error?: string;
}

export interface UseConversationModeNavigationInput {
    readonly client: TacoClient;
    readonly conversationMode: WorkspaceMode;
    readonly setConversationMode: (mode: WorkspaceMode) => void;
    readonly startupMode: WorkspaceMode | undefined;
    readonly startupReady: boolean;
    readonly activeCwd: string;
    readonly workspaces: Readonly<Record<string, WorkspaceState>>;
    readonly visibleWorkspaceCwds: readonly string[];
    readonly conversations: readonly ImConversationEntry[] | null;
    readonly conversationsError: string | null;
    readonly refreshConversations: () => Promise<void>;
    readonly botSettled: boolean;
    readonly refreshBots: () => Promise<BotDmActivitySnapshot>;
    readonly setActiveGroupId: (groupId: string | null) => void;
    readonly uiLanguage: SupportedLocale;
    readonly enterWorkspaceDraft: (cwd: string, isCurrent?: () => boolean) => Promise<boolean>;
    readonly openImConversation: (
        cwd: string,
        sid: string,
        isCurrent?: () => boolean,
        opts?: { readonly rollbackOnFailure?: boolean },
    ) => Promise<boolean>;
    readonly openBotWorkspace: (
        cwd: string,
        sid?: string,
        isCurrent?: () => boolean,
        opts?: {
            readonly onboard?: boolean;
            readonly uiLocale?: SupportedLocale;
            readonly rollbackOnFailure?: boolean;
        },
    ) => Promise<boolean>;
    readonly beginSessionOpenRequest: () => () => boolean;
    readonly invalidateSessionOpenRequest: () => void;
    readonly targetMatchesMode: boolean;
    /** True when startup settled with no active or default transport workspace available. */
    readonly transportUnavailable?: boolean;
}

export interface UseConversationModeNavigationResult {
    readonly selectConversationMode: (mode: WorkspaceMode) => void;
    readonly retryModeNavigation: () => void;
    readonly cancelPendingModeNavigation: () => void;
    readonly modeNavState: ModeNavState;
    readonly channelFilter: string | null;
    readonly setChannelFilter: (filter: string | null) => void;
}

function isLocalWorkspaceCwd(cwd: string): boolean {
    return cwd.length > 0 && !cwd.startsWith(IM_CWD_PREFIX) && !cwd.startsWith(BOT_CWD_PREFIX);
}

function pickMostRecentConversation(
    conversations: readonly ImConversationEntry[],
): ImConversationEntry | null {
    if (conversations.length === 0) return null;
    const sorted = [...conversations].sort((a, b) => {
        if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
        const aCwd = makeImCwd(a.channelId, a.peerId, a.chatId);
        const bCwd = makeImCwd(b.channelId, b.peerId, b.chatId);
        return aCwd.localeCompare(bCwd);
    });
    return sorted[0] ?? null;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export function useConversationModeNavigation({
    client,
    conversationMode,
    setConversationMode,
    startupMode,
    startupReady,
    activeCwd,
    workspaces,
    visibleWorkspaceCwds,
    conversations,
    conversationsError,
    refreshConversations,
    botSettled,
    refreshBots,
    setActiveGroupId,
    uiLanguage,
    enterWorkspaceDraft,
    openImConversation,
    openBotWorkspace,
    beginSessionOpenRequest,
    invalidateSessionOpenRequest,
    targetMatchesMode,
    transportUnavailable = false,
}: UseConversationModeNavigationInput): UseConversationModeNavigationResult {
    const [channelFilter, setChannelFilter] = useState<string | null>(null);
    const [modeNavState, setModeNavState] = useState<ModeNavState>({
        mode: conversationMode,
        status: "idle",
    });
    const [pendingEntryMode, setPendingEntryMode] = useState<WorkspaceMode | null>(null);
    const pendingTokenRef = useRef<(() => boolean) | null>(null);
    const activeEntryModeRef = useRef<WorkspaceMode | null>(null);
    const startupEntryHandledRef = useRef(false);
    const lastLocalWorkspaceCwdRef = useRef<string>("");

    const workspacesRef = useRef(workspaces);
    workspacesRef.current = workspaces;
    const visibleWorkspaceCwdsRef = useRef(visibleWorkspaceCwds);
    visibleWorkspaceCwdsRef.current = visibleWorkspaceCwds;
    const uiLanguageRef = useRef(uiLanguage);
    uiLanguageRef.current = uiLanguage;

    useEffect(() => {
        if (isLocalWorkspaceCwd(activeCwd) && workspaces[activeCwd]) {
            lastLocalWorkspaceCwdRef.current = activeCwd;
        }
    }, [activeCwd, workspaces]);

    const cancelPendingModeNavigation = useCallback(() => {
        invalidateSessionOpenRequest();
        pendingTokenRef.current = null;
        activeEntryModeRef.current = null;
        setPendingEntryMode(null);
        setModeNavState((prev) =>
            prev.status === "idle" && prev.mode === conversationMode
                ? prev
                : { mode: conversationMode, status: "idle" },
        );
    }, [conversationMode, invalidateSessionOpenRequest]);

    // External mode changes (e.g. cold-start channel downgrade) must cancel any
    // in-flight auto-open so a late response cannot bounce the user back.
    useEffect(() => {
        if (
            activeEntryModeRef.current !== null &&
            activeEntryModeRef.current !== conversationMode
        ) {
            invalidateSessionOpenRequest();
            pendingTokenRef.current = null;
            activeEntryModeRef.current = null;
            setPendingEntryMode(null);
            setModeNavState({ mode: conversationMode, status: "idle" });
        }
    }, [conversationMode, invalidateSessionOpenRequest]);

    const startEntry = useCallback(
        (mode: WorkspaceMode) => {
            const isCurrent = beginSessionOpenRequest();
            pendingTokenRef.current = isCurrent;
            activeEntryModeRef.current = mode;
            setModeNavState({ mode, status: "resolving" });
            setPendingEntryMode(mode);
        },
        [beginSessionOpenRequest],
    );

    const resolveWorkspaceEntry = useCallback(
        async (isCurrent: () => boolean) => {
            const currentWorkspaces = workspacesRef.current;
            const visible = visibleWorkspaceCwdsRef.current;
            const preferred = lastLocalWorkspaceCwdRef.current;
            const target =
                preferred && currentWorkspaces[preferred]
                    ? preferred
                    : (visible[0] ??
                      Object.keys(currentWorkspaces).find((cwd) => isLocalWorkspaceCwd(cwd)) ??
                      "");
            if (!target) {
                if (isCurrent()) {
                    activeEntryModeRef.current = null;
                    setModeNavState({ mode: "workspace", status: "idle" });
                }
                return;
            }
            const ok = await enterWorkspaceDraft(target, isCurrent);
            if (!isCurrent()) return;
            activeEntryModeRef.current = null;
            setModeNavState(
                ok ? { mode: "workspace", status: "idle" } : { mode: "workspace", status: "error" },
            );
        },
        [enterWorkspaceDraft],
    );

    const resolveImEntry = useCallback(
        async (entry: ImConversationEntry, isCurrent: () => boolean) => {
            const cwd = makeImCwd(entry.channelId, entry.peerId, entry.chatId);
            const ok = await openImConversation(cwd, entry.sessionId, isCurrent, {
                rollbackOnFailure: false,
            });
            if (!isCurrent()) return;
            activeEntryModeRef.current = null;
            setModeNavState(ok ? { mode: "im", status: "idle" } : { mode: "im", status: "error" });
        },
        [openImConversation],
    );

    const resolveBotEntry = useCallback(
        async (isCurrent: () => boolean) => {
            try {
                const snapshot = await refreshBots();
                if (!isCurrent()) return;
                if (snapshot.bots.length === 0) {
                    activeEntryModeRef.current = null;
                    setModeNavState({ mode: "bot", status: "idle" });
                    return;
                }
                const dmActivity =
                    snapshot.dmActivityByBotId !== undefined
                        ? snapshot.dmActivityByBotId
                        : (
                              await fetchLegacyBotDmActivity(
                                  client,
                                  snapshot.bots,
                                  workspacesRef.current,
                                  isCurrent,
                              )
                          ).activityByBotId;
                if (!isCurrent()) return;
                const selection = pickMostActiveBot(snapshot.bots, dmActivity);
                if (!selection) {
                    activeEntryModeRef.current = null;
                    setModeNavState({ mode: "bot", status: "idle" });
                    return;
                }
                const botCwd = makeBotCwd(selection.bot.id);
                const ok =
                    selection.existingDmSessionId !== undefined
                        ? await openBotWorkspace(botCwd, selection.existingDmSessionId, isCurrent, {
                              rollbackOnFailure: false,
                          })
                        : await openBotWorkspace(botCwd, undefined, isCurrent, {
                              onboard: true,
                              uiLocale: uiLanguageRef.current,
                              rollbackOnFailure: false,
                          });
                if (!isCurrent()) return;
                activeEntryModeRef.current = null;
                setModeNavState(
                    ok ? { mode: "bot", status: "idle" } : { mode: "bot", status: "error" },
                );
            } catch (err) {
                if (!isCurrent()) return;
                activeEntryModeRef.current = null;
                setModeNavState({ mode: "bot", status: "error", error: errorMessage(err) });
            }
        },
        [client, openBotWorkspace, refreshBots],
    );

    // One-shot resolution for cross-mode entry, cold-start startupMode, and retries.
    useEffect(() => {
        if (!pendingEntryMode) return;
        if (pendingEntryMode !== conversationMode) {
            pendingTokenRef.current = null;
            setPendingEntryMode(null);
            return;
        }
        const isCurrent = pendingTokenRef.current;
        if (!isCurrent?.()) {
            setPendingEntryMode(null);
            return;
        }

        if (pendingEntryMode === "workspace") {
            setPendingEntryMode(null);
            void resolveWorkspaceEntry(isCurrent);
            return;
        }

        if (pendingEntryMode === "im") {
            if (conversations === null) {
                if (conversationsError) {
                    activeEntryModeRef.current = null;
                    setPendingEntryMode(null);
                    setModeNavState({ mode: "im", status: "error", error: conversationsError });
                } else if (transportUnavailable) {
                    activeEntryModeRef.current = null;
                    setPendingEntryMode(null);
                    setModeNavState({ mode: "im", status: "error" });
                }
                return;
            }
            setPendingEntryMode(null);
            const target = pickMostRecentConversation(conversations);
            if (!target) {
                activeEntryModeRef.current = null;
                setModeNavState({ mode: "im", status: "idle" });
                return;
            }
            void resolveImEntry(target, isCurrent);
            return;
        }

        if (!botSettled && !transportUnavailable) return;
        setPendingEntryMode(null);
        void resolveBotEntry(isCurrent);
    }, [
        botSettled,
        conversationMode,
        conversations,
        conversationsError,
        pendingEntryMode,
        resolveBotEntry,
        resolveImEntry,
        resolveWorkspaceEntry,
        transportUnavailable,
    ]);

    // Cold-start `startupMode` ("im" | "bot") lands on its own mode's target once.
    useEffect(() => {
        if (startupEntryHandledRef.current) return;
        if (!startupReady) return;
        if (startupMode !== "im" && startupMode !== "bot") {
            startupEntryHandledRef.current = true;
            return;
        }
        if (conversationMode !== startupMode) return;
        startupEntryHandledRef.current = true;
        if (targetMatchesMode) return;
        if (startupMode === "im") setChannelFilter(null);
        startEntry(startupMode);
    }, [conversationMode, startEntry, startupMode, startupReady, targetMatchesMode]);

    const selectConversationMode = useCallback(
        (nextMode: WorkspaceMode) => {
            if (nextMode === conversationMode) return;
            startupEntryHandledRef.current = true;
            invalidateSessionOpenRequest();
            if (nextMode !== "bot") setActiveGroupId(null);
            if (nextMode === "im") setChannelFilter(null);
            setConversationMode(nextMode);
            startEntry(nextMode);
        },
        [
            conversationMode,
            invalidateSessionOpenRequest,
            setActiveGroupId,
            setConversationMode,
            startEntry,
        ],
    );

    const retryModeNavigation = useCallback(() => {
        if (conversationMode === "im") {
            setChannelFilter(null);
            if (conversations === null && conversationsError) {
                const isCurrent = beginSessionOpenRequest();
                pendingTokenRef.current = isCurrent;
                setPendingEntryMode(null);
                setModeNavState({ mode: "im", status: "resolving" });
                void refreshConversations().finally(() => {
                    if (isCurrent()) setPendingEntryMode("im");
                });
                return;
            }
            startEntry("im");
            if (conversations === null) {
                void refreshConversations();
            }
            return;
        }
        startEntry(conversationMode);
    }, [
        beginSessionOpenRequest,
        conversationMode,
        conversations,
        conversationsError,
        refreshConversations,
        startEntry,
    ]);

    // Keep modeNavState scoped to the active mode if an external route flips mode.
    const visibleModeNavState: ModeNavState =
        modeNavState.mode === conversationMode
            ? modeNavState
            : { mode: conversationMode, status: "idle" };

    return {
        selectConversationMode,
        retryModeNavigation,
        cancelPendingModeNavigation,
        modeNavState: visibleModeNavState,
        channelFilter,
        setChannelFilter,
    };
}
