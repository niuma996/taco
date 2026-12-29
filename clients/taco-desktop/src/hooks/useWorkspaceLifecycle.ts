/**
 * useWorkspaceLifecycle — open, switch, attach, list workspaces (sidecar state then reducer mirror).
 * Prompt/turn path (sendPrompt/abortPrompt, composer pending semantics, lazy-create guard) stays in useWorkspaces; shared state (reducer, activeCwd, notifications) passed in so useWorkspaces owns declarations.
 */

import type { ForkSessionResult, SessionListResult, SupportedLocale } from "@taco-ai/protocol";
import {
    asSessionId,
    asWorkspaceId,
    BOT_CWD_PREFIX,
    ErrorCodes,
    IM_CWD_PREFIX,
    parseBotCwd,
    SESSION_LIST_DEFAULT_LIMIT,
} from "@taco-ai/protocol";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { bootMark, bootPhase } from "../lib/bootTrace";
import { findPendingAskUserIds, historyToUiMessages } from "../lib/chat/chatUtils";
import { snapshotToUiMessages } from "../lib/chat/sessionSnapshot";
import { executionFromRuntime, getSessionState } from "../lib/chat/sessionState";
import {
    toSessionMeta,
    type WorkspaceAction,
    type WorkspaceState,
} from "../lib/chat/workspaceReducer";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { loadGlobalConfig } from "../lib/globalConfig";
import type { PushNotificationOptions } from "../lib/notifications";
import type { SnapshotRecovery } from "../lib/sessionPushProcessor";
import { sessionSynchronization } from "../lib/sessionSync";
import {
    initDefaultCwd,
    isValidWorkspaceCwd,
    loadWorkspaces,
    persistActiveCwd,
    persistCwds,
    persistWorkspaceRemoval,
    pruneMissingCwds,
    resolveActiveCwd,
} from "../lib/workspaceStorage";
import { sidecarLogListenerReady } from "./useSidecarStream";

export interface UseWorkspaceLifecycleApi {
    /** Invalidate pending navigation when the caller opens a draft or another pane. */
    markNavigationIntent: () => number;
    getNavigationVersion: () => number;
    initFromStorage: () => Promise<void>;
    reloadAllWorkspaces: () => Promise<void>;
    loadMoreSessions: (cwd: string) => Promise<boolean>;
    forgetWorkspace: (cwd: string) => Promise<void>;
    openWorkspace: (rawCwd: string) => Promise<boolean>;
    browseAndOpen: () => Promise<void>;
    /** Whether the switch still owns navigation when loading finishes. */
    switchWorkspace: (
        cwd: string,
        opts?: { readonly targetSessionId?: string },
    ) => Promise<boolean>;
    /** Returns true when the session is ready and active, false on failure or cancellation. */
    attachSession: (cwd: string, sid: string, isCurrent?: () => boolean) => Promise<boolean>;
    openImConversation: (
        cwd: string,
        sid: string,
        isCurrent?: () => boolean,
        opts?: { readonly rollbackOnFailure?: boolean },
    ) => Promise<boolean>;
    openBotWorkspace: (
        cwd: string,
        sid?: string,
        isCurrent?: () => boolean,
        opts?: {
            readonly onboard?: boolean;
            readonly uiLocale?: SupportedLocale;
            readonly rollbackOnFailure?: boolean;
        },
    ) => Promise<boolean>;
    restoreSessionSnapshot: (
        cwd: string,
        sid: string,
        sessionKind: "main" | "subagent",
        isCurrent?: () => boolean,
    ) => Promise<SnapshotRecovery>;
    /** Delete a session; resolves false when the transcript could not be removed. */
    deleteSession: (cwd: string, sid: string) => Promise<boolean>;
    renameSession: (cwd: string, sid: string, name: string) => Promise<void>;
    /** Fork a session at or before `entryId` and insert the new session in the sidebar. */
    forkSession: (
        cwd: string,
        sourceSessionId: string,
        opts: {
            readonly entryId: string;
            readonly position: "at" | "before";
            readonly uiLocale?: SupportedLocale;
        },
    ) => Promise<ForkSessionResult>;
    /**
     * True once `initDefaultCwd()` has settled — on success AND on failure.
     * Gates UI that pre-fills from `getDefaultCwd()`: reading it earlier yields
     * the empty synchronous placeholder. Deliberately not "the default resolved
     * successfully": when the Tauri call fails the default stays empty forever,
     * and gating on a non-empty cwd would hide onboarding permanently on a
     * fresh install, leaving no path to pick a directory manually.
     */
    defaultCwdSettled: boolean;
    /** Refresh one workspace's session list (sidebar titles) without attaching. */
    refreshSessionList: (cwd: string) => Promise<void>;
    /** Ensure a workspace's session list is loaded without changing the active workspace. */
    ensureWorkspaceSessions: (cwd: string) => Promise<void>;
    /** Re-attach the given session, reading through a ref so callers created
     *  before this hook's callbacks (e.g. the SidecarAction dispatcher) can
     *  reach the latest closure without a TDZ or stale-capture hazard. */
    attachSessionRef: MutableRefObject<(cwd: string, sid: string) => Promise<boolean>>;
}

/**
 * How a virtual workspace open (`im://`, `bot://`) finishes.
 *
 * The two openers share every step up to the activation and then diverge:
 * an IM conversation attaches its session *before* activating, while a bot
 * workspace activates first and attaches afterwards (only when a session id
 * is known). The order is load-bearing — see the openers below.
 */
type VirtualOpenPlan =
    | { readonly activateBeforeAttach: false; readonly sid: string }
    | {
          readonly activateBeforeAttach: true;
          /**
           * Resolves the session to attach. `aborted` cancels the open before
           * the workspace is activated.
           */
          readonly resolveSid: (
              discardIfStale: () => boolean,
          ) => Promise<{ readonly aborted: boolean; readonly sid?: string }>;
      };

export interface UseWorkspaceLifecycleOptions {
    client: TacoClient;
    /** Optional navigation clock owned by useWorkspaces (including new-draft intents). */
    getNavigationVersion?: () => number;
    dispatchWs: (action: WorkspaceAction) => void;
    /** Latest committed workspaces map, for read-after-write paths. */
    workspacesRef: MutableRefObject<Record<string, WorkspaceState>>;
    activeCwd: string;
    setActiveCwd: (cwd: string) => void;
    pushNotification: (msg: string, opts?: PushNotificationOptions) => void;
}

export function useWorkspaceLifecycle({
    client,
    getNavigationVersion: getExternalNavigationVersion,
    dispatchWs,
    workspacesRef,
    activeCwd,
    setActiveCwd,
    pushNotification,
}: UseWorkspaceLifecycleOptions): UseWorkspaceLifecycleApi {
    const navigationVersion = useRef(0);
    const connectionGeneration = useRef(0);
    const listEpochs = useRef(new Map<string, number>());
    const inFlightListLoads = useRef(new Map<string, Promise<void>>());
    const listedWorkspaces = useRef(new Set<string>());
    const removedWorkspaces = useRef(new Set<string>());
    const activeCwdRef = useRef(activeCwd);
    activeCwdRef.current = activeCwd;
    const attachOwners = useRef(new Map<string, symbol>());
    const markNavigationIntent = useCallback(() => ++navigationVersion.current, []);
    const getNavigationVersion = useCallback(() => navigationVersion.current, []);
    const beginNavigation = useCallback(() => {
        const version = markNavigationIntent();
        const external = getExternalNavigationVersion?.();
        return () =>
            version === navigationVersion.current && external === getExternalNavigationVersion?.();
    }, [markNavigationIntent, getExternalNavigationVersion]);
    const beginList = useCallback((cwd: string, bindConnection = true) => {
        const epoch = (listEpochs.current.get(cwd) ?? 0) + 1;
        listEpochs.current.set(cwd, epoch);
        const generation = connectionGeneration.current;
        return () =>
            epoch === listEpochs.current.get(cwd) &&
            (!bindConnection || generation === connectionGeneration.current);
    }, []);
    useEffect(() => {
        let disposed = false;
        const invalidate = () => {
            connectionGeneration.current++;
        };
        const unsubscribeReady = client.onConnectionReady?.(() => {
            invalidate();
            for (const [cwd, ws] of Object.entries(workspacesRef.current)) {
                for (const sid of Object.keys(ws.sessionStatesById))
                    dispatchWs({ type: "SESSION_UNCERTAIN", cwd, sid });
            }
        });
        const unsubscribeEpoch = client.onWorkspaceEpochChanged(invalidate);
        let unlisten: (() => void) | undefined;
        void listen("sidecar-exited", invalidate)
            .then((off) => {
                if (disposed) off();
                else unlisten = off;
            })
            .catch(() => {
                // Browser-only consumers have no native event bus. Connection-ready
                // and workspace epoch subscriptions still invalidate old responses.
            });
        return () => {
            disposed = true;
            invalidate();
            unsubscribeReady?.();
            unsubscribeEpoch();
            unlisten?.();
        };
    }, [client, dispatchWs, workspacesRef]);

    /** StrictMode double-run guard — see initFromStorage top. */
    const initStartedRef = useRef(false);
    /** See `UseWorkspaceLifecycleApi.defaultCwdSettled`. */
    const [defaultCwdSettled, setDefaultCwdSettled] = useState(false);

    /** Apply a SessionListResult to the reducer. Centralizes the
     *  result→dispatch mapping so initial load, refresh, and load-more share
     *  one place to thread nextCursor + total through. dispatchWs is a
     *  useReducer dispatch, so no deps are needed. */
    const dispatchListResult = useCallback(
        (cwd: string, result: SessionListResult, append: boolean): void => {
            if (removedWorkspaces.current.has(cwd)) return;
            listedWorkspaces.current.add(cwd);
            dispatchWs({
                type: "LOAD_SESSIONS",
                cwd,
                sessions: (result.sessions ?? []).map(toSessionMeta),
                nextCursor: result.nextCursor
                    ? { updatedAt: result.nextCursor.updatedAt, id: result.nextCursor.id }
                    : undefined,
                total:
                    result.total ??
                    (append
                        ? workspacesRef.current[cwd]?.listTotal
                        : (result.sessions ?? []).length),
                append,
            });
        },
        [dispatchWs, workspacesRef],
    );

    const loadWorkspaceSessions = useCallback(
        (cwd: string): Promise<void> => {
            const existing = inFlightListLoads.current.get(cwd);
            if (existing) return existing;
            const request = (async () => {
                const isCurrent = beginList(cwd, false);
                // The stderr listener must be up before the sidecar can emit a
                // startup line, or the first log is dropped (Tauri's event bus
                // is fire-and-forget). initFromStorage awaits this once at mount;
                // any other code path that calls client.start must do the same.
                await sidecarLogListenerReady;
                // debugMode no longer needs to be passed per-call: the Rust host reads
                // it from ~/.taco/desktop.json at spawn time, so every spawn
                // (prewarm, reconnect, Apply & Restart) sees the current value.
                for (let attempt = 0; attempt < 2; attempt++) {
                    await client.start(asWorkspaceId(cwd));
                    // Default page size (no full:true) — pagination must actually page on
                    // initial load, not fetch every session up front.
                    if (!isCurrent() || removedWorkspaces.current.has(cwd)) return;
                    const generation = connectionGeneration.current;
                    const list = await client.sessionList({ workspace: asWorkspaceId(cwd) });
                    if (!isCurrent() || removedWorkspaces.current.has(cwd)) return;
                    if (generation === connectionGeneration.current) {
                        dispatchListResult(cwd, list, false);
                        return;
                    }
                    // A reconnect or epoch bump invalidated the in-flight response.
                    // If another path already populated the list, nothing left to do.
                    if (workspacesRef.current[cwd]?.listTotal !== undefined) return;
                }
                throw new Error("session list interrupted by reconnect");
            })().finally(() => {
                if (inFlightListLoads.current.get(cwd) === request) {
                    inFlightListLoads.current.delete(cwd);
                }
            });
            inFlightListLoads.current.set(cwd, request);
            return request;
        },
        [client, dispatchListResult, beginList, workspacesRef],
    );

    /** Refresh only one workspace's session list (pull latest name etc. for the sidebar).
     * Does NOT `client.start`, attach, or change activeSession. Used after send / rename to
     * refresh sidebar titles. Strictly distinct from `reloadAllWorkspaces` (which force-attaches
     * sessions[0] after a restart) — that one would swap the user's current panel away. */
    const refreshSessionList = useCallback(
        async (cwd: string): Promise<void> => {
            try {
                // Re-fetch as one page sized to what the user has already paged
                // in, so a refresh after a turn keeps an expanded list expanded
                // instead of collapsing it back to the first page.
                const isCurrent = beginList(cwd);
                const loaded = workspacesRef.current[cwd]?.sessions.length ?? 0;
                const list = await client.sessionList({
                    workspace: asWorkspaceId(cwd),
                    ...(loaded > SESSION_LIST_DEFAULT_LIMIT ? { limit: loaded } : undefined),
                });
                if (isCurrent()) dispatchListResult(cwd, list, false);
            } catch (err) {
                console.error("[taco] refreshSessionList failed", cwd, err);
            }
        },
        [client, dispatchListResult, workspacesRef, beginList],
    );

    const ensureWorkspaceSessions = useCallback(
        async (cwd: string): Promise<void> => {
            const workspace = workspacesRef.current[cwd];
            if (
                removedWorkspaces.current.has(cwd) ||
                workspace?.listTotal !== undefined ||
                listedWorkspaces.current.has(cwd)
            ) {
                return;
            }
            await loadWorkspaceSessions(cwd);
        },
        [loadWorkspaceSessions, workspacesRef],
    );

    const attachSession = useCallback(
        async (
            cwd: string,
            sessionId: string,
            isCurrent: () => boolean = () => true,
        ): Promise<boolean> => {
            const currentNavigation = beginNavigation();
            const navigationIsCurrent = () =>
                currentNavigation() && isCurrent() && !removedWorkspaces.current.has(cwd);
            const owner = Symbol();
            attachOwners.current.set(cwd, owner);
            const releaseLoading = (
                type: "ATTACH_FAILED" | "ATTACH_FINISHED" = "ATTACH_FAILED",
            ) => {
                if (attachOwners.current.get(cwd) === owner)
                    dispatchWs({ type, cwd, sid: sessionId });
            };
            const generation = connectionGeneration.current;
            const connectionIsCurrent = () =>
                generation === connectionGeneration.current && !removedWorkspaces.current.has(cwd);
            const cached = getSessionState(workspacesRef.current[cwd], sessionId);
            const executionRevision = cached?.executionRevision ?? 0;
            dispatchWs({ type: "ATTACH_START", cwd, sid: sessionId });
            if (
                cached?.historyLoaded &&
                !cached.truncated &&
                cached.sync === "current" &&
                cached.execution !== "unknown"
            ) {
                dispatchWs({
                    type: "ATTACH",
                    cwd,
                    sid: sessionId,
                    messages: cached.messages,
                    pendingAskUserIds: Object.keys(cached.askUserPending),
                    execution: cached.execution,
                    makeActive: true,
                });
                return navigationIsCurrent();
            }
            const synchronization = sessionSynchronization(client);
            let attachResult: Awaited<ReturnType<typeof client.sessionAttach>>;
            try {
                attachResult = await client.sessionAttach({
                    workspace: asWorkspaceId(cwd),
                    sessionId: asSessionId(sessionId),
                });
            } catch (err) {
                if (!connectionIsCurrent()) return false;
                console.error("[taco] sessionAttach failed", cwd, sessionId, err);
                if (navigationIsCurrent())
                    pushNotification(`Cannot open session: ${(err as Error).message}`);
                if ((err as { code?: string }).code === ErrorCodes.NotFound) {
                    dispatchWs({ type: "REMOVE_SESSION", cwd, sid: sessionId });
                } else {
                    releaseLoading();
                }
                return false;
            }
            if (!connectionIsCurrent()) return false;
            if (synchronization && typeof client.sessionSnapshotGet === "function") {
                const restored = await synchronization.refresh(
                    cwd,
                    sessionId,
                    cached?.kind ?? "main",
                );
                if (!connectionIsCurrent()) return false;
                if (!restored) {
                    releaseLoading();
                    return false;
                }
                if (navigationIsCurrent()) {
                    dispatchWs({ type: "SELECT_SESSION", cwd, sid: sessionId });
                    return true;
                }
                releaseLoading("ATTACH_FINISHED");
                return false;
            }
            const inFlightAgentToolCallIds = attachResult?.inFlightAgentToolCallIds;
            const settledBackgroundSubSessionIds = attachResult?.settledBackgroundSubSessionIds;
            const activeSubagentChatRuns = attachResult?.activeSubagentChatRuns;
            let hist: Awaited<ReturnType<typeof client.sessionHistory>>;
            try {
                hist = await client.sessionHistory({
                    workspace: asWorkspaceId(cwd),
                    sessionId: asSessionId(sessionId),
                });
            } catch (err) {
                if (!connectionIsCurrent()) return false;
                console.error("[taco] sessionHistory failed", cwd, sessionId, err);
                if (navigationIsCurrent())
                    pushNotification(`Cannot load session history: ${(err as Error).message}`);
                // Failed history is not an authoritative empty transcript.
                releaseLoading();
                return false;
            }
            if (!connectionIsCurrent()) return false;
            const messages = historyToUiMessages(
                hist.entries as Parameters<typeof historyToUiMessages>[0],
                { inFlightAgentToolCallIds },
            );
            const active = navigationIsCurrent();
            dispatchWs({
                type: "ATTACH",
                cwd,
                sid: sessionId,
                messages,
                pendingAskUserIds: findPendingAskUserIds(messages),
                inFlightAgentToolCallIds,
                settledBackgroundSubSessionIds,
                activeSubagentChatRuns,
                execution: attachResult?.execution,
                executionRevision,
                makeActive: active,
            });
            // Hydrate the captured target only if no newer push replaced its entry.
            try {
                const previousTasks =
                    workspacesRef.current[cwd]?.sessionStatesById[sessionId]?.taskSnapshot;
                const tasks = await client.sessionTasksGet({
                    workspace: asWorkspaceId(cwd),
                    sessionId: asSessionId(sessionId),
                });
                if (!connectionIsCurrent()) return active;
                if (
                    workspacesRef.current[cwd]?.sessionStatesById[sessionId]?.taskSnapshot ===
                    previousTasks
                ) {
                    dispatchWs({
                        type: "TASKS_UPDATED",
                        cwd,
                        sid: sessionId,
                        active: tasks.active,
                        history: tasks.history,
                    });
                }
            } catch {
                /* Older sidecars may lack this RPC. */
            }
            if (!connectionIsCurrent()) return active;
            try {
                const previousPlan =
                    workspacesRef.current[cwd]?.sessionStatesById[sessionId]?.planState;
                const plan = await client.sessionPlanStateGet({
                    workspace: asWorkspaceId(cwd),
                    sessionId: asSessionId(sessionId),
                });
                if (!connectionIsCurrent()) return active;
                if (
                    workspacesRef.current[cwd]?.sessionStatesById[sessionId]?.planState ===
                    previousPlan
                ) {
                    dispatchWs({
                        type: "PLAN_STATE_UPDATED",
                        cwd,
                        sid: sessionId,
                        active: plan.active,
                        currentSlug: plan.currentSlug,
                    });
                }
            } catch {
                /* Older sidecars may lack this RPC. */
            }
            return active;
        },
        [client, dispatchWs, pushNotification, workspacesRef, beginNavigation],
    );

    const attachSessionRef = useRef(attachSession);
    useEffect(() => {
        attachSessionRef.current = attachSession;
    }, [attachSession]);

    // Indirection for the deferred cold-start retry: initFromStorage is declared
    // before reloadAllWorkspaces, so it reaches the reload through this ref
    // rather than naming the later-declared callback (which would be a TDZ
    // error in the deps array).
    const reloadAllWorkspacesRef = useRef<() => Promise<void>>(() => Promise.resolve());

    /** Set when cold start gave up on every retry; consumed by the epoch
     *  handler below once a replacement daemon is actually serving. */
    const pendingSessionReloadRef = useRef(false);

    const switchWorkspace = useCallback(
        async (cwd: string, opts?: { readonly targetSessionId?: string }): Promise<boolean> => {
            const navigationIsCurrent = beginNavigation();
            if (opts?.targetSessionId) {
                dispatchWs({ type: "PREPARE_SESSION_OPEN", cwd, sid: opts.targetSessionId });
            }
            setActiveCwd(cwd);
            persistActiveCwd(cwd);
            dispatchWs({ type: "SET_ACTIVE", cwd });
            // Cold start only fetches the active workspace, so switching is
            // where every other workspace gets its first list. `listTotal` is
            // the "never fetched" marker: it stays undefined until a
            // LOAD_SESSIONS lands, which distinguishes an unfetched workspace
            // from one that was fetched and is genuinely empty (total 0). Refetching
            // on every switch would put a `session.list` on a hot UI path.
            let ws = workspacesRef.current[cwd];
            if (
                !removedWorkspaces.current.has(cwd) &&
                ws?.listTotal === undefined &&
                !listedWorkspaces.current.has(cwd)
            ) {
                try {
                    await loadWorkspaceSessions(cwd);
                    ws = workspacesRef.current[cwd];
                } catch (e) {
                    // Leave the sidebar empty rather than blocking the switch —
                    // the user is already looking at this workspace. Record the
                    // error so the sidebar shows retry instead of spinning forever.
                    console.error("[taco] sessionList failed on switch", cwd, e);
                    if (!removedWorkspaces.current.has(cwd)) {
                        dispatchWs({
                            type: "LOAD_SESSIONS_FAILED",
                            cwd,
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                }
            }
            // Intentionally do NOT auto-attach sessions[0] here. Switching
            // workspaces must land the user on the new-chat splash; opening
            // an existing session is the sidebar's job (Sidebar onAttach →
            // attachSession). Picking a session implicitly here would
            // resurrect stale history on every workspace switch.
            return navigationIsCurrent();
        },
        [dispatchWs, setActiveCwd, workspacesRef, loadWorkspaceSessions, beginNavigation],
    );

    const initFromStorage = useCallback(async () => {
        // StrictMode double-run guard: React 18 dev mount effects run twice. client.start is
        // idempotent (ensuredCwds + shared readiness) and already blocks duplicate spawn, but
        // the full init (sessionList / attach / loadGlobalConfig / dispatch) must not repeat.
        // The in-flight ref guarantees a single run.
        if (initStartedRef.current) return;
        initStartedRef.current = true;
        const navigationIsCurrent = beginNavigation();
        bootMark("ui.initFromStorage.enter");
        // Block until the stderr listener is up — otherwise startup lines
        // emitted by the sidecar between cmd.spawn and the listener's
        // `await listen(...)` returning are lost. Tauri's event bus is
        // fire-and-forget; there is no replay for late subscribers.
        await bootPhase("ui.sidecarLogListenerReady", () => sidecarLogListenerReady);
        // Read opened + active cwd from desktop.json in one loadWorkspaces IPC (also runs legacy localStorage migration); overlaps with initDefaultCwd since read never touches default cwd.
        // Consumers needing real default cwd (pruneMissingCwds reseed, resolveActiveCwd fallback) run after await when placeholder replaced.
        // initDefaultCwd settles (never throws, empty fallback on error) so await only promises settled; try/finally protects defaultCwdSettled flag if bootPhase throws (stuck flag would hide onboarding).
        const workspacesPromise = bootPhase("ui.loadWorkspaces", () => loadWorkspaces());
        try {
            await bootPhase("ui.initDefaultCwd", () => initDefaultCwd());
        } finally {
            setDefaultCwdSettled(true);
        }
        const { opened: openedRaw, active: storedActive } = await workspacesPromise;
        // pruneMissingCwds stats every opened path — on macOS a path under a
        // TCC-protected ancestor (~/Documents, ~/Desktop) is a candidate stall
        // point, so it is timed apart from the read that feeds it.
        const opened = await bootPhase("ui.pruneMissingCwds", () => pruneMissingCwds(openedRaw));
        bootMark("ui.opened", `count=${opened.length} list=${opened.join(",")}`);
        // resolveActiveCwd is a pure function: prefers the stored active, then
        // opened[0], then the default cwd. We still validate storedActive
        // against opened because the desktop.json active can outlive a workspace
        // that was dropped during pruning.
        const activeTarget =
            opened.length === 0
                ? ""
                : resolveActiveCwd(
                      storedActive && opened.includes(storedActive) ? storedActive : null,
                      opened,
                  );
        if (navigationIsCurrent()) setActiveCwd(activeTarget);
        // Persist the post-prune list back so a workspace that disappeared
        // between sessions does not get carried forward. Failure is logged but
        // non-fatal — the in-memory `opened` already excludes the dropped ones.
        await persistCwds(opened);
        for (const cwd of opened) dispatchWs({ type: "UPSERT_WORKSPACE", cwd });
        if (navigationIsCurrent() && activeTarget)
            dispatchWs({ type: "SET_ACTIVE", cwd: activeTarget });
        // No workspace to load: `resolveActiveCwd` returns "" when nothing is
        // opened and `initDefaultCwd` failed (see `defaultCwdSettled`). `asWorkspaceId`
        // rejects "", so the leader barrier and per-cwd retries below would only
        // sleep through their delays on a guaranteed TypeError. Onboarding picks a
        // directory and loads it from there.
        if (activeTarget !== "") {
            // Spawn-time env now read from ~/.taco/desktop.json by Rust (client.start takes no options); local pre-spawn LS reads still serve synchronous UI (theme, language).
            // Cold-start leader barrier: single client.start(activeCwd) before per-cwd Promise.all so retries don't race prewarm's slow daemon reap/respawn (which stranded sidebar 30+s). Budget short: 3 attempts (~4s); on leader failure fall back to deferred background retry so empty sidebar renders immediately.
            const leaderDelays = [0, 1000, 3000];
            let leaderOk = false;
            let leaderLastErr: unknown;
            bootMark("ui.leader.barrier_enter", `cwd=${activeTarget}`);
            for (const [i, delay] of leaderDelays.entries()) {
                if (delay > 0) {
                    await new Promise((r) => setTimeout(r, delay));
                }
                try {
                    // Each attempt is timed separately: client.start carries its own
                    // 10s awaitHandshake ceiling, so 3 attempts can legitimately
                    // consume ~34s. Per-attempt marks distinguish "one slow attempt"
                    // from "the budget was walked to exhaustion".
                    await bootPhase(`ui.leader.start.attempt${i}`, () =>
                        client.start(asWorkspaceId(activeTarget)),
                    );
                    leaderOk = true;
                    break;
                } catch (err) {
                    leaderLastErr = err;
                }
            }
            bootMark("ui.leader.barrier_exit", `ok=${leaderOk}`);
            if (!leaderOk) {
                console.error(
                    "[taco] leader start failed (daemon not ready in budget); scheduling background retry",
                    activeTarget,
                    leaderLastErr,
                );
                // Non-blocking fallback: retry the full load once, well after the
                // cold-start window. If the daemon is just slow (not dead), this
                // fills the sidebar without the user staring at an empty panel;
                // if it's truly dead, the empty state + this error is the signal.
                setTimeout(() => {
                    void reloadAllWorkspacesRef.current().catch((e) => {
                        console.error("[taco] background session reload failed", e);
                    });
                }, 5000);
            }
            // Sidecar spawn-time env (debugMode → TACO_DEBUG_LLM_PAYLOAD) is read from
            // ~/.taco/desktop.json by the Rust host, so client.start no longer takes options.
            //
            // Only the active workspace is fetched here. Fetching all of `opened` made cold start
            // pay for workspaces the user cannot see: five concurrent session.list calls, each
            // walking that workspace's whole session store on the daemon — that both delayed the
            // one list the sidebar renders and drove daemon memory up, pushing calls past their
            // 15s ceiling. The rest load on demand (see switchWorkspace). Per-cwd retries are now
            // a safety net only — leader barrier usually succeeds on first attempt.
            const delays = [0, 1000, 2000];
            let anyExhausted = false;
            {
                const cwd = activeTarget;
                let lastErr: unknown;
                for (const delay of delays) {
                    if (delay > 0) {
                        console.warn(`[taco] retrying start+sessionList for ${cwd} in ${delay}ms`);
                        await new Promise((r) => setTimeout(r, delay));
                    }
                    try {
                        await bootPhase(`ui.percwd.start[${cwd}]`, () =>
                            client.start(asWorkspaceId(cwd)),
                        );
                        // sessionList is bounded only by rpcTimeoutMs, which
                        // defaults to 1,000,000ms. If the daemon accepts the
                        // connection and completes the handshake but never
                        // answers this call, the await parks here for ~17min
                        // with no error to catch — the mark is how we tell that
                        // apart from a slow-but-answering daemon.
                        const isCurrent = beginList(cwd);
                        const list = await bootPhase(`ui.percwd.sessionList[${cwd}]`, () =>
                            client.sessionList({ workspace: asWorkspaceId(cwd) }),
                        );
                        if (isCurrent()) {
                            dispatchListResult(cwd, list, false);
                            lastErr = undefined;
                            break;
                        }
                        // A connection-ready or epoch bump mid-flight invalidated this response.
                        // Don't break while the workspace is still unfetched or it stays stuck in loading.
                        if (workspacesRef.current[cwd]?.listTotal !== undefined) {
                            lastErr = undefined;
                            break;
                        }
                        lastErr = new Error("session list interrupted by reconnect");
                    } catch (err) {
                        lastErr = err;
                    }
                }
                if (lastErr !== undefined) {
                    console.error(
                        "[taco] loadWorkspaceSessions failed after retries",
                        cwd,
                        lastErr,
                    );
                    bootMark(`ui.percwd.exhausted[${cwd}]`);
                    dispatchWs({
                        type: "LOAD_SESSIONS_FAILED",
                        cwd,
                        error: lastErr instanceof Error ? lastErr.message : String(lastErr),
                    });
                    anyExhausted = true;
                }
            }
            // Per-cwd retry exhaustion latches pendingSessionReloadRef instead of terminal empty sidebar (covers daemon dying right after leader barrier with leaderOk===true).
            // No timer retry: retries and daemon respawn timing drift (gap can exceed fixed delays); epoch handler reloads once new daemon answers initialize.
            if (anyExhausted) {
                pendingSessionReloadRef.current = true;
            }
        }
        // Sidebar is populated at this point — everything after is the active
        // workspace's chat panel, not the session list the user is waiting on.
        bootMark("ui.sessionlists_done");
        try {
            await bootPhase("ui.loadGlobalConfig", () => loadGlobalConfig(client));
        } catch (e) {
            console.error("[taco] loadGlobalConfig failed", e);
        }
        // Intentionally do NOT auto-attach the first session on cold start.
        // First-use / restart lands the user on the new-chat splash; opening
        // a prior session is the sidebar's job. Auto-attaching here would
        // surface stale history on every restart.
        bootMark("ui.initFromStorage.done");
    }, [
        client,
        dispatchListResult,
        dispatchWs,
        setActiveCwd,
        beginList,
        beginNavigation,
        workspacesRef,
    ]);

    /** Called after sidecar restart — the sidecar process is replaced, so all attached session
     * IDs become invalid in the new process. Refetch every workspace's session list so the
     * sidebar renders against the new daemon. Sessions stay unopened: the user lands on the
     * new-chat splash, just like a cold start. */
    const reloadAllWorkspaces = useCallback(async (): Promise<void> => {
        const openedCwds = Object.keys(workspacesRef.current);
        // Active cwd lives in desktop.json now (it survives the sidecar restart
        // that triggered this reload — localStorage would also have survived, but
        // we go through the new path to keep both sources in sync).
        await Promise.all(
            openedCwds.map(async (cwd) => {
                // Two attempts, because this reload is itself the recovery path:
                // in dev the daemon is replaced often enough that a single call
                // can land in the window between one dying and its replacement
                // binding, and a failure here has nothing behind it.
                for (const delay of [0, 2000]) {
                    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
                    try {
                        const isCurrent = beginList(cwd);
                        const list = await client.sessionList({ workspace: asWorkspaceId(cwd) });
                        if (isCurrent()) dispatchListResult(cwd, list, false);
                        return;
                    } catch (err) {
                        console.error("[taco] sessionList failed (restart)", cwd, err);
                    }
                }
            }),
        );
    }, [client, dispatchListResult, workspacesRef, beginList]);

    useEffect(() => {
        reloadAllWorkspacesRef.current = reloadAllWorkspaces;
    }, [reloadAllWorkspaces]);

    // Recovery for a cold start that exhausted its retries (see initFromStorage).
    // Fires when the replacement daemon answers `initialize` — both on daemon
    // replacement (epoch change) and on first-ever connection ready (when cold
    // start failed before observing an initial instanceId, so epochs classifies
    // the new daemon as "new" rather than "replaced"). Latch-and-clear so the
    // reload runs once per failed cold start.
    useEffect(() => {
        const triggerPendingReload = () => {
            if (!pendingSessionReloadRef.current) return;
            pendingSessionReloadRef.current = false;
            bootMark("ui.percwd.reload_after_epoch");
            void reloadAllWorkspacesRef.current().catch((e) => {
                console.error("[taco] post-exhaustion session reload failed", e);
            });
        };
        const offEpoch = client.onWorkspaceEpochChanged(triggerPendingReload);
        const offReady = client.onConnectionReady?.(triggerPendingReload);
        return () => {
            offEpoch();
            offReady?.();
        };
    }, [client]);

    const openWorkspace = useCallback(
        async (rawCwd: string): Promise<boolean> => {
            const navigationIsCurrent = beginNavigation();
            const cwd = rawCwd.trim().replace(/\/+$/, "");
            if (!cwd) return false;
            if (!isValidWorkspaceCwd(cwd)) {
                const msg = `Invalid workspace path: ${JSON.stringify(cwd)} (contains glob or shell metacharacters; use a real directory path)`;
                console.error("[taco] openWorkspace rejected", cwd);
                pushNotification(msg, { kind: "workspace-open" });
                return false;
            }
            removedWorkspaces.current.delete(cwd);
            if (!workspacesRef.current[cwd]) {
                // Build the next cwd list up front and persist it immediately:
                // reading workspacesRef.current right after dispatchWs would be
                // stale and would drop the new cwd from desktop.json.
                const nextCwds = [...Object.keys(workspacesRef.current), cwd];
                dispatchWs({ type: "UPSERT_WORKSPACE", cwd });
                persistCwds(nextCwds);
            }
            try {
                await loadWorkspaceSessions(cwd);
                if (navigationIsCurrent() && !removedWorkspaces.current.has(cwd))
                    await switchWorkspace(cwd);
                return true;
            } catch (err) {
                const msg = `Failed to open ${cwd}: ${(err as Error).message}`;
                console.error("[taco] openWorkspace failed", cwd, err);
                // Tagged so the onboarding modal can show *this* failure instead
                // of whatever unrelated message happens to be newest.
                pushNotification(msg, { kind: "workspace-open" });
                return false;
            }
        },
        [
            dispatchWs,
            loadWorkspaceSessions,
            pushNotification,
            switchWorkspace,
            workspacesRef,
            beginNavigation,
        ],
    );

    const browseAndOpen = useCallback(async () => {
        try {
            const picked = await openDialog({ directory: true, multiple: false });
            if (typeof picked === "string" && picked.length > 0) {
                await openWorkspace(picked);
            }
        } catch (err) {
            const msg = `Failed to open folder picker: ${(err as Error).message}`;
            console.error("[taco] browse failed", err);
            pushNotification(msg);
        }
    }, [openWorkspace, pushNotification]);

    /**
     * Owner of the open currently in flight for a virtual workspace. `im://`
     * and `bot://` keys never overlap, so one map covers both openers: a later
     * open of the same cwd takes over, and the earlier one must not roll back
     * a workspace it no longer owns.
     */
    const virtualOpenOwners = useRef(new Map<string, symbol>());

    /**
     * Shared orchestration for opening a virtual workspace (`im://`, `bot://`).
     * Seeds the workspace entry, loads its sessions, activates and attaches.
     * The two openers differ only in the activation/attach order, which the
     * plan carries — the steps themselves are not duplicated.
     */
    const openVirtualWorkspace = useCallback(
        async (
            cwd: string,
            isCurrent: () => boolean,
            plan: VirtualOpenPlan,
            failureLabel: string,
            failureLog: string,
            opts?: { readonly rollbackOnFailure?: boolean },
        ): Promise<boolean> => {
            const rollbackOnFailure = opts?.rollbackOnFailure ?? true;
            removedWorkspaces.current.delete(cwd);
            let navigationIsCurrent = beginNavigation();
            const addedNew = !workspacesRef.current[cwd];
            const owner = Symbol("virtual-open");
            virtualOpenOwners.current.set(cwd, owner);
            let activated = false;
            const discardIfStale = (): boolean => {
                if (isCurrent() && navigationIsCurrent() && !removedWorkspaces.current.has(cwd))
                    return false;
                const ws = workspacesRef.current[cwd];
                // Only roll back our own unused placeholder. A later opener or
                // direct navigation may already own the same workspace.
                if (
                    addedNew &&
                    virtualOpenOwners.current.get(cwd) === owner &&
                    !ws?.active &&
                    !ws?.activeSession &&
                    !ws?.loadingSessionId
                ) {
                    dispatchWs({ type: "REMOVE_WORKSPACE", cwd });
                    virtualOpenOwners.current.delete(cwd);
                }
                return true;
            };
            const handleFailure = (err?: unknown): false => {
                if (discardIfStale()) return false;
                if (err !== undefined) {
                    const msg = `${failureLabel}${(err as Error).message}`;
                    console.error(failureLog, cwd, err);
                    pushNotification(msg);
                }
                // Roll back the half-opened workspace so a later retry starts
                // from a clean state instead of a dangling empty entry.
                if (addedNew && virtualOpenOwners.current.get(cwd) === owner) {
                    dispatchWs({ type: "REMOVE_WORKSPACE", cwd });
                    virtualOpenOwners.current.delete(cwd);
                }
                if (rollbackOnFailure) {
                    if (prevActive) {
                        setActiveCwd(prevActive);
                        dispatchWs({ type: "SET_ACTIVE", cwd: prevActive });
                    }
                } else if (activated) {
                    setActiveCwd("");
                    dispatchWs({ type: "SET_ACTIVE", cwd: "" });
                }
                return false;
            };
            if (discardIfStale()) return false;
            // Seed WorkspaceState FIRST — the ATTACH reducer is a no-op without
            // an existing entry, so the order is load-bearing.
            if (addedNew) {
                dispatchWs({ type: "UPSERT_WORKSPACE", cwd });
            }
            const prevActive = activeCwd;
            // Activate inline rather than via switchWorkspace: that helper
            // auto-attaches sessions[0] when the workspace has no active
            // session, which would attach the wrong conversation (or flash
            // it) before our own attach lands. It also persists activeCwd,
            // and a virtual key (im:// / bot://) must not reach the desktop.json
            // `workspaces.active` field — the next launch would resolve an
            // activeCwd with no WorkspaceState.
            const activate = (): void => {
                activated = true;
                setActiveCwd(cwd);
                dispatchWs({ type: "SET_ACTIVE", cwd });
            };
            const attach = async (sid: string): Promise<boolean> => {
                const externalVersion = getExternalNavigationVersion?.();
                const attaching = attachSession(cwd, sid, isCurrent);
                const version = getNavigationVersion();
                navigationIsCurrent = () =>
                    version === getNavigationVersion() &&
                    externalVersion === getExternalNavigationVersion?.();
                return attaching;
            };
            try {
                // Same path openWorkspace uses: awaits sidecarLogListenerReady,
                // passes debugMode to client.start (read from desktop.json by the Rust host),
                // and loads the workspace sessions for the sidebar. A bare
                // client.start() would leave ws.sessions empty, so the Sidebar
                // would render no sessions for the conversation even though the
                // chat itself attached fine.
                await loadWorkspaceSessions(cwd);
                if (discardIfStale()) return false;
                if (plan.activateBeforeAttach) {
                    const resolved = await plan.resolveSid(discardIfStale);
                    if (resolved.aborted) return false;
                    if (resolved.sid) {
                        dispatchWs({ type: "PREPARE_SESSION_OPEN", cwd, sid: resolved.sid });
                    }
                    activate();
                    if (resolved.sid) {
                        const attached = await attach(resolved.sid);
                        if (!attached) return handleFailure();
                        if (discardIfStale()) return false;
                    }
                    return true;
                }
                const attached = await attach(plan.sid);
                if (!attached) return handleFailure();
                if (discardIfStale()) return false;
                // Activation stays after the awaited work so an obsolete request
                // can never take the UI back while a newer mode switch is in
                // progress.
                activate();
                return true;
            } catch (err) {
                return handleFailure(err);
            }
        },
        [
            activeCwd,
            attachSession,
            dispatchWs,
            loadWorkspaceSessions,
            setActiveCwd,
            pushNotification,
            workspacesRef,
            beginNavigation,
            getNavigationVersion,
            getExternalNavigationVersion,
        ],
    );

    const openImConversation = useCallback(
        async (
            cwd: string,
            sid: string,
            isCurrent: () => boolean = () => true,
            opts?: { readonly rollbackOnFailure?: boolean },
        ): Promise<boolean> =>
            openVirtualWorkspace(
                cwd,
                isCurrent,
                { activateBeforeAttach: false, sid },
                "Failed to open IM conversation: ",
                "[taco] openImConversation failed",
                opts,
            ),
        [openVirtualWorkspace],
    );

    const openBotWorkspace = useCallback(
        async (
            cwd: string,
            sid?: string,
            isCurrent: () => boolean = () => true,
            opts?: {
                readonly onboard?: boolean;
                readonly uiLocale?: SupportedLocale;
                readonly rollbackOnFailure?: boolean;
            },
        ): Promise<boolean> =>
            openVirtualWorkspace(
                cwd,
                isCurrent,
                {
                    activateBeforeAttach: true,
                    resolveSid: async (discardIfStale) => {
                        let targetSid = sid;
                        if (!targetSid && opts?.onboard) {
                            const parsed = parseBotCwd(cwd);
                            if (parsed) {
                                try {
                                    const onboarded = await client.botsOnboard({
                                        botId: parsed.botId,
                                        ...(opts.uiLocale ? { uiLocale: opts.uiLocale } : {}),
                                    });
                                    if (discardIfStale()) return { aborted: true };
                                    targetSid = onboarded.sessionId;
                                    if (onboarded.started) {
                                        void refreshSessionList(cwd);
                                    }
                                } catch (onboardErr) {
                                    console.warn("[taco] botsOnboard failed", cwd, onboardErr);
                                    pushNotification(
                                        `Failed to start bot greeting: ${
                                            onboardErr instanceof Error
                                                ? onboardErr.message
                                                : String(onboardErr)
                                        }`,
                                    );
                                }
                            }
                        }
                        return { aborted: false, sid: targetSid };
                    },
                },
                "Failed to open bot: ",
                "[taco] openBotWorkspace failed",
                opts,
            ),
        [openVirtualWorkspace, client, refreshSessionList, pushNotification],
    );

    const restoreSessionSnapshot = useCallback(
        async (
            cwd: string,
            sessionId: string,
            _sessionKind: "main" | "subagent",
            isCurrent: () => boolean = () => true,
        ): Promise<SnapshotRecovery> => {
            const generation = connectionGeneration.current;
            const canInstall = () => isCurrent() && generation === connectionGeneration.current;
            if (!canInstall()) return { recovered: false };
            try {
                const snapshot = await client.sessionSnapshotGet({
                    workspace: asWorkspaceId(cwd),
                    sessionId: asSessionId(sessionId),
                });
                if (!canInstall()) return { recovered: false };
                const messages = snapshotToUiMessages(snapshot);
                dispatchWs({
                    type: "RESTORE_SESSION_SNAPSHOT",
                    cwd,
                    sid: sessionId,
                    sessionKind: snapshot.sessionKind,
                    messages,
                    sync: "recovering",
                    runtime: snapshot.runtime,
                    tasks: snapshot.tasks,
                    planState: snapshot.planState,
                    pendingAskUserIds:
                        snapshot.sessionKind === "main"
                            ? findPendingAskUserIds(messages)
                            : undefined,
                });
                if (snapshot.runtime) {
                    return {
                        recovered: true,
                        snapshotSeq: snapshot.snapshotSeq,
                        execution: executionFromRuntime(snapshot.runtime),
                    };
                }
                // Older snapshots cannot certify whether a run is executing.
                dispatchWs({
                    type: "SET_SESSION_EXECUTION",
                    cwd,
                    sid: sessionId,
                    execution: "unknown",
                });
                if (snapshot.tasks) {
                    dispatchWs({
                        type: "TASKS_UPDATED",
                        cwd,
                        sid: sessionId,
                        active: snapshot.tasks.active,
                        history: snapshot.tasks.history,
                    });
                }
                if (snapshot.planState) {
                    dispatchWs({
                        type: "PLAN_STATE_UPDATED",
                        cwd,
                        sid: sessionId,
                        active: snapshot.planState.active,
                        currentSlug: snapshot.planState.currentSlug,
                    });
                }
                return { recovered: true, snapshotSeq: snapshot.snapshotSeq };
            } catch (err) {
                if (!canInstall()) return { recovered: false };
                console.error("[taco] session snapshot recovery failed", cwd, sessionId, err);
                // Push-driven (a seq gap in the sidecar's stream), not a click.
                pushNotification(`Session recovery failed: ${(err as Error).message}`, {
                    source: "sidecar",
                });
                return { recovered: false };
            }
        },
        [client, dispatchWs, pushNotification],
    );

    const forgetWorkspace = useCallback(
        async (cwd: string): Promise<void> => {
            const version = getNavigationVersion();
            const isVirtual = cwd.startsWith(IM_CWD_PREFIX) || cwd.startsWith(BOT_CWD_PREFIX);
            const next = isVirtual
                ? ""
                : (Object.keys(workspacesRef.current).find(
                      (path) =>
                          path !== cwd &&
                          !path.startsWith(IM_CWD_PREFIX) &&
                          !path.startsWith(BOT_CWD_PREFIX),
                  ) ?? "");
            if (!isVirtual) {
                await persistWorkspaceRemoval(
                    cwd,
                    activeCwdRef.current === cwd ? next : activeCwdRef.current,
                );
            }
            removedWorkspaces.current.add(cwd);
            beginList(cwd);
            inFlightListLoads.current.delete(cwd);
            listedWorkspaces.current.delete(cwd);
            attachOwners.current.delete(cwd);
            dispatchWs({ type: "REMOVE_WORKSPACE", cwd });
            if (activeCwdRef.current === cwd) {
                if (version === getNavigationVersion()) markNavigationIntent();
                setActiveCwd(next);
                dispatchWs({ type: "SET_ACTIVE", cwd: next });
            }
        },
        [
            dispatchWs,
            workspacesRef,
            setActiveCwd,
            beginList,
            getNavigationVersion,
            markNavigationIntent,
        ],
    );

    /**
     * Delete a session. Returns whether the transcript is gone — a failed
     * delete leaves the session in place, and the caller must not act as if
     * the chat had been closed.
     *
     * The workspace that lost its open chat is *not* moved into another one:
     * deleting a conversation is not a request to read a different one. The
     * caller decides what the workspace lands on.
     */
    const deleteSession = useCallback(
        async (cwd: string, sessionId: string): Promise<boolean> => {
            try {
                await client.sessionDelete({
                    workspace: asWorkspaceId(cwd),
                    sessionId: asSessionId(sessionId),
                });
            } catch (err) {
                const msg = `Failed to delete session: ${(err as Error).message}`;
                console.error("[taco] deleteSession failed", cwd, sessionId, err);
                pushNotification(msg);
                return false;
            }
            dispatchWs({ type: "REMOVE_SESSION", cwd, sid: sessionId });
            return true;
        },
        [client, dispatchWs, pushNotification],
    );

    /** Sidebar "load more" handler. Reads the cursor from reducer state and
     *  appends the next page. If the cursor is missing (e.g. a refresh reset
     *  it), the call is a no-op. */
    const loadMoreSessions = useCallback(
        async (cwd: string): Promise<boolean> => {
            const cursor = workspacesRef.current[cwd]?.listCursor;
            if (!cursor) return true;
            const isCurrent = beginList(cwd);
            try {
                const list = await client.sessionList({
                    workspace: asWorkspaceId(cwd),
                    cursor: {
                        updatedAt: cursor.updatedAt,
                        id: asSessionId(cursor.id),
                    },
                });
                if (isCurrent()) dispatchListResult(cwd, list, true);
                return true;
            } catch (err) {
                console.error("[taco] loadMoreSessions failed", cwd, err);
                return false;
            }
        },
        [client, dispatchListResult, workspacesRef, beginList],
    );

    const renameSession = useCallback(
        async (cwd: string, sessionId: string, name: string): Promise<void> => {
            try {
                await client.sessionRename({
                    workspace: asWorkspaceId(cwd),
                    sessionId: asSessionId(sessionId),
                    name,
                });
            } catch (err) {
                const msg = `Failed to rename session: ${(err as Error).message}`;
                console.error("[taco] renameSession failed", cwd, sessionId, err);
                pushNotification(msg);
                return;
            }
            // Reload only the current workspace's session list so the sidebar sees the new name.
            // Rename doesn't change the session set/order, so reloadAllWorkspaces (which iterates
            // every cwd and may accidentally attach) is unnecessary; the backend _nameCache was
            // precisely updated by rename, so this list call won't hit disk.
            await refreshSessionList(cwd);
        },
        [client, refreshSessionList, pushNotification],
    );

    const forkSession = useCallback(
        async (
            cwd: string,
            sourceSessionId: string,
            opts: {
                readonly entryId: string;
                readonly position: "at" | "before";
                readonly uiLocale?: SupportedLocale;
            },
        ): Promise<ForkSessionResult> => {
            const result = await client.sessionFork({
                workspace: asWorkspaceId(cwd),
                sessionId: asSessionId(sourceSessionId),
                entryId: opts.entryId,
                position: opts.position,
                ...(opts.uiLocale ? { uiLocale: opts.uiLocale } : {}),
            });
            dispatchWs({
                type: "ADD_SESSION",
                cwd,
                session: toSessionMeta({
                    id: result.sessionId,
                    cwd: asWorkspaceId(cwd),
                    filePath: result.filePath,
                    createdAt: result.createdAt,
                    updatedAt: result.updatedAt,
                    kind: "main",
                    name: result.name,
                    messageCount: result.messageCount,
                }),
                makeActive: false,
            });
            return result;
        },
        [client, dispatchWs],
    );

    return {
        markNavigationIntent,
        getNavigationVersion,
        initFromStorage,
        reloadAllWorkspaces,
        loadMoreSessions,
        openWorkspace,
        forgetWorkspace,
        browseAndOpen,
        switchWorkspace,
        attachSession,
        openImConversation,
        openBotWorkspace,
        restoreSessionSnapshot,
        deleteSession,
        renameSession,
        forkSession,
        defaultCwdSettled,
        refreshSessionList,
        ensureWorkspaceSessions,
        attachSessionRef,
    };
}
