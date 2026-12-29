import {
    asSessionId,
    asWorkspaceId,
    ErrorCodes,
    PushMethods,
    type ServerPush,
    type SessionEventsGetResult,
    WORKSPACE_ANY,
} from "@taco-ai/protocol";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../src/components/ToastProvider";
import { useGitWorkspace } from "../../src/hooks/useGitWorkspace";
import {
    getSessionRecoveryTargets,
    type UseSidecarStreamOpts,
    useSidecarStream,
} from "../../src/hooks/useSidecarStream";
import { useWorkspaces } from "../../src/hooks/useWorkspaces";
import { createSessionState, getSessionState } from "../../src/lib/chat/sessionState";
import { createEmptyWorkspace } from "../../src/lib/chat/workspaceReducer";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { createDesktopQueryClient, resourceQueryKey } from "../../src/lib/queries/queryClient";
import { queryWrapper } from "../helpers/queryWrapper";

const listeners = vi.hoisted(() => new Map<string, (event: unknown) => void>());
vi.mock("@tauri-apps/api/event", () => ({
    listen: vi.fn(async (name, handler) => {
        listeners.set(name, handler);
        return () => listeners.delete(name);
    }),
}));
vi.mock("../../src/lib/workspaceStorage", () => ({
    persistActiveCwd: vi.fn(),
    persistCwds: vi.fn(),
    initDefaultCwd: vi.fn(async () => ""),
    getDefaultCwd: () => "",
    isValidWorkspaceCwd: () => true,
    loadWorkspaces: vi.fn(async () => ({ opened: [], active: "" })),
    pruneMissingCwds: vi.fn(async (cwds: string[]) => cwds),
    resolveActiveCwd: () => "",
}));
afterEach(() => {
    cleanup();
    listeners.clear();
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}
function frame(sid: string, seq: number): ServerPush {
    return {
        jsonrpc: "2.0",
        method: "session.event",
        workspace: asWorkspaceId("/w"),
        session: asSessionId(sid),
        seq,
        params: { event: { type: "run_end" } },
    };
}
function replay(events: ServerPush[]): SessionEventsGetResult {
    return { events, firstSeq: 1, lastSeq: events.at(-1)?.seq ?? 0, resetRequired: false };
}
function setup(
    getEvents = vi.fn(async () => replay([])),
    overrides: Partial<UseSidecarStreamOpts> = {},
    q = queryWrapper(),
) {
    let push!: (p: ServerPush) => void;
    let ready!: (instance?: string) => void;
    const client = {
        onPush: vi.fn((cb) => {
            push = cb;
            return () => {};
        }),
        onWorkspaceEpochChanged: vi.fn(() => () => {}),
        onConnectionReady: vi.fn((cb) => {
            ready = cb;
            return () => {};
        }),
        sessionEventsGet: getEvents,
        sessionAttach: vi.fn(async () => ({ execution: "running" as const })),
        sessionSnapshotGet: vi.fn(async ({ sessionId }) => ({
            sessionId,
            sessionKind: "main" as const,
            snapshotSeq: 0,
            history: { sessionId, leafEntryId: null, entries: [] },
            runtime: {
                operation: { id: "run", kind: "run" as const, startedAt: 1, status: "open" },
                tools: [],
                queues: [],
                pendingCommandPermissions: [],
                inFlightAgentToolCallIds: [],
                settledBackgroundSubSessionIds: [],
                pendingAskUserToolCallIds: [],
            },
        })),
    } as unknown as TacoClient;
    const onAction = vi.fn();
    const onSnapshotRequired = vi.fn(async () => ({ recovered: false as const }));
    const opts = {
        ...overrides,
        onAction,
        onSnapshotRequired,
        onLogLine: vi.fn(),
        getRecoveryTargets: () => [
            { cwd: "/w", sid: "A" },
            { cwd: "/w", sid: "B" },
            { cwd: "/w", sid: "C" },
        ],
    };
    renderHook(() => useSidecarStream(client, opts), { wrapper: q.wrapper });
    return {
        client,
        queryClient: q.queryClient,
        wrapper: q.wrapper,
        push: (p: ServerPush) => push(p),
        ready: () => ready("same-instance"),
        onAction,
        getEvents,
        sessionAttach: client.sessionAttach,
        sessionSnapshotGet: client.sessionSnapshotGet,
    };
}
async function flush() {
    await act(async () => {});
}

describe("useSidecarStream isolation", () => {
    it("invalidates association and configuration queries for the pushed workspace", async () => {
        const q = queryWrapper();
        const h = setup(undefined, {}, q);
        const associatedKey = resourceQueryKey(
            h.client,
            "workspace-associations",
            "workspace",
            "/w",
        );
        const skillKey = resourceQueryKey(h.client, "skills", "/w", "effective");
        const skillContentKey = resourceQueryKey(h.client, "skill-content", "/w", "effective");
        const agentKey = resourceQueryKey(h.client, "agents", "/w", "effective");
        const agentContentKey = resourceQueryKey(h.client, "agent-content", "/w", "effective");
        const inheritedAssociationKey = resourceQueryKey(
            h.client,
            "workspace-associations",
            "channel",
            "chan-1",
        );
        const otherSkillKey = resourceQueryKey(h.client, "skills", "/other", "effective");
        for (const key of [
            associatedKey,
            inheritedAssociationKey,
            skillKey,
            skillContentKey,
            agentKey,
            agentContentKey,
            otherSkillKey,
        ]) {
            q.queryClient.setQueryData(key, []);
        }

        await act(async () =>
            h.push({
                jsonrpc: "2.0",
                method: PushMethods.WorkspaceAssociationsChanged,
                workspace: asWorkspaceId("/w"),
                params: { key: { scope: "workspace", id: "/w" } },
            }),
        );
        expect(q.queryClient.getQueryState(associatedKey)?.isInvalidated).toBe(true);
        expect(q.queryClient.getQueryState(inheritedAssociationKey)?.isInvalidated).toBe(true);
        expect(q.queryClient.getQueryState(skillKey)?.isInvalidated).toBe(true);
        expect(q.queryClient.getQueryState(skillContentKey)?.isInvalidated).toBe(true);
        expect(q.queryClient.getQueryState(agentKey)?.isInvalidated).toBe(true);
        expect(q.queryClient.getQueryState(agentContentKey)?.isInvalidated).toBe(true);
        expect(q.queryClient.getQueryState(otherSkillKey)?.isInvalidated).toBe(false);
    });

    it.each(["created", "removed"] as const)(
        "refreshes live Git and worktrees on a process-level %s push",
        async (kind) => {
            const q = queryWrapper();
            const { queryClient, wrapper } = q;
            const h = setup(undefined, {}, q);
            const gitInspect = vi.fn().mockResolvedValue({ status: "not_repository" });
            const worktreeList = vi.fn().mockResolvedValue({ worktrees: [] });
            Object.assign(h.client, { gitInspect, worktreeList });
            const gitKey = resourceQueryKey(h.client, "git", "/project/sub");
            const worktreesKey = resourceQueryKey(h.client, "worktrees", "/project");
            const inactiveKey = resourceQueryKey(h.client, "worktrees", "/other-project");
            const otherClientKey = resourceQueryKey({}, "git", "/project");
            const unrelatedKey = resourceQueryKey(h.client, "models", "/project");
            for (const key of [inactiveKey, otherClientKey, unrelatedKey])
                queryClient.setQueryData(key, []);
            renderHook(
                () => {
                    useGitWorkspace(h.client, "/project/sub");
                    useQuery({ queryKey: worktreesKey, queryFn: () => worktreeList() });
                },
                { wrapper },
            );
            await waitFor(() => expect(queryClient.getQueryState(gitKey)?.status).toBe("success"));
            await waitFor(() =>
                expect(queryClient.getQueryState(worktreesKey)?.status).toBe("success"),
            );
            gitInspect.mockResolvedValue({ status: "missing" });
            const params = { projectRoot: "/project", path: "/worktrees/feature", kind };
            await act(async () =>
                h.push({
                    jsonrpc: "2.0",
                    method: PushMethods.WorktreeChanged,
                    workspace: WORKSPACE_ANY,
                    params,
                }),
            );
            await waitFor(() => expect(gitInspect).toHaveBeenCalledTimes(2));
            await waitFor(() => expect(worktreeList).toHaveBeenCalledTimes(2));
            expect(queryClient.getQueryData(gitKey)).toEqual({ status: "missing" });
            expect(queryClient.getQueryState(inactiveKey)?.isInvalidated).toBe(true);
            expect(queryClient.getQueryState(otherClientKey)?.isInvalidated).toBe(false);
            expect(queryClient.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
            expect(h.getEvents).not.toHaveBeenCalled();
            expect(h.onAction).not.toHaveBeenCalled();
        },
    );

    it("probes live execution through a passive snapshot without attaching", async () => {
        const h = setup();
        h.ready();
        await flush();
        expect(h.sessionAttach).not.toHaveBeenCalled();
        expect(h.sessionSnapshotGet).toHaveBeenCalledTimes(3);
        expect(h.onAction).toHaveBeenCalledWith({
            type: "SET_SESSION_EXECUTION",
            cwd: "/w",
            sid: "A",
            execution: "running",
        });
    });

    it("selects current, running, waiting and unknown caches without scanning historical rows", () => {
        const idle = {
            ...createSessionState(),
            execution: "idle" as const,
            sync: "current" as const,
        };
        const ws = {
            ...createEmptyWorkspace("/w"),
            activeSession: "selected",
            sessionStatesById: {
                selected: idle,
                idle,
                running: { ...idle, execution: "running" as const },
                waiting: { ...idle, askUserPending: { question: true as const } },
                unknown: createSessionState(),
            },
            sessions: [{ id: "historical", createdAt: "2026-01-01" }],
        };
        expect(
            getSessionRecoveryTargets({ "/w": ws }, "/w")
                .map((t) => t.sid)
                .sort(),
        ).toEqual(["running", "selected", "unknown", "waiting"]);
    });

    it("prioritizes selection before offscreen waiting, running and unknown caches", () => {
        const base = {
            ...createSessionState(),
            execution: "idle" as const,
            sync: "current" as const,
        };
        const offscreen = {
            ...createEmptyWorkspace("/other"),
            sessionStatesById: {
                unknown: createSessionState(),
                running: { ...base, execution: "running" as const },
                waiting: { ...base, askUserPending: { question: true as const } },
            },
        };
        const current = {
            ...createEmptyWorkspace("/w"),
            activeSession: "selected",
            sessionStatesById: { selected: base },
        };
        expect(
            getSessionRecoveryTargets({ "/other": offscreen, "/w": current }, "/w").map((t) => [
                t.sid,
                t.selected,
            ]),
        ).toEqual([
            ["selected", true],
            ["waiting", false],
            ["running", false],
            ["unknown", false],
        ]);
    });

    it("re-attaches only the selected main session when passive snapshot has no runtime", async () => {
        let ready!: (instance?: string) => void;
        let push!: (p: ServerPush) => void;
        const sessionAttach = vi.fn(async () => ({ execution: "idle" as const }));
        const sessionSnapshotGet = vi.fn(async ({ sessionId }) => ({
            sessionId,
            sessionKind: "main" as const,
            snapshotSeq: 0,
            history: { sessionId, leafEntryId: null, entries: [] },
        }));
        const onAction = vi.fn();
        const onSnapshotRequired = vi.fn(async () => ({
            recovered: true as const,
            snapshotSeq: 2,
            execution: "running" as const,
        }));
        const onLogLine = vi.fn();
        const client = {
            onPush: vi.fn((cb) => {
                push = cb;
                return () => {};
            }),
            onWorkspaceEpochChanged: vi.fn(() => () => {}),
            onConnectionReady: vi.fn((cb) => {
                ready = cb;
                return () => {};
            }),
            sessionEventsGet: vi.fn(async () => replay([])),
            sessionAttach,
            sessionSnapshotGet,
        } as unknown as TacoClient;
        const q = queryWrapper();
        renderHook(
            () =>
                useSidecarStream(client, {
                    onAction,
                    onSnapshotRequired,
                    onLogLine,
                    getRecoveryTargets: () => [
                        { cwd: "/w", sid: "selected", sessionKind: "main", selected: true },
                        { cwd: "/w", sid: "background", sessionKind: "main", selected: false },
                        { cwd: "/w", sid: "child", sessionKind: "subagent", selected: true },
                    ],
                }),
            { wrapper: q.wrapper },
        );
        ready("restarted");
        await flush();
        expect(sessionSnapshotGet).toHaveBeenCalledTimes(3);
        expect(sessionAttach).toHaveBeenCalledTimes(1);
        expect(sessionAttach).toHaveBeenCalledWith({
            workspace: asWorkspaceId("/w"),
            sessionId: asSessionId("selected"),
        });
        expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
        expect(onAction).toHaveBeenCalledWith({
            type: "SET_SESSION_EXECUTION",
            cwd: "/w",
            sid: "selected",
            execution: "running",
        });
        // Cursor advanced to snapshotSeq=2: seq 2 is dropped as duplicate, seq 3 delivers.
        push(frame("selected", 2));
        push(frame("selected", 3));
        await flush();
        expect(
            onAction.mock.calls.filter(([a]) => a.type === "EVENT" && a.sid === "selected"),
        ).toHaveLength(1);
        expect(onLogLine).not.toHaveBeenCalled();
    });

    it("removes the selected session without logging a probe error when re-attach returns NotFound", async () => {
        let ready!: (instance?: string) => void;
        const sessionAttach = vi.fn(async () => {
            throw Object.assign(new Error("session not found"), { code: ErrorCodes.NotFound });
        });
        const onAction = vi.fn();
        const onSnapshotRequired = vi.fn(async () => ({ recovered: false as const }));
        const onLogLine = vi.fn();
        const client = {
            onPush: vi.fn(() => () => {}),
            onWorkspaceEpochChanged: vi.fn(() => () => {}),
            onConnectionReady: vi.fn((cb) => {
                ready = cb;
                return () => {};
            }),
            sessionEventsGet: vi.fn(async () => replay([])),
            sessionAttach,
            sessionSnapshotGet: vi.fn(async ({ sessionId }) => ({
                sessionId,
                sessionKind: "main" as const,
                snapshotSeq: 0,
                history: { sessionId, leafEntryId: null, entries: [] },
            })),
        } as unknown as TacoClient;
        const q = queryWrapper();
        renderHook(
            () =>
                useSidecarStream(client, {
                    onAction,
                    onSnapshotRequired,
                    onLogLine,
                    getRecoveryTargets: () => [
                        { cwd: "/w", sid: "gone", sessionKind: "main", selected: true },
                    ],
                }),
            { wrapper: q.wrapper },
        );
        ready("restarted");
        await flush();
        expect(sessionAttach).toHaveBeenCalledTimes(1);
        expect(onSnapshotRequired).not.toHaveBeenCalled();
        expect(onAction).toHaveBeenCalledWith({
            type: "REMOVE_SESSION",
            cwd: "/w",
            sid: "gone",
        });
        const removeIndex = onAction.mock.calls.findIndex(
            ([action]) => action.type === "REMOVE_SESSION" && action.sid === "gone",
        );
        expect(removeIndex).toBeGreaterThanOrEqual(0);
        expect(
            onAction.mock.calls
                .slice(removeIndex + 1)
                .some(([action]) => action.type === "SET_SESSION_SYNC" && action.sid === "gone"),
        ).toBe(false);
        expect(onLogLine).not.toHaveBeenCalled();
    });

    it("uses App's helper and real workspace dispatcher to repair a same-instance reconnect with no new push", async () => {
        const readyHandlers = new Set<(instance?: string) => void>();
        let push!: (frame: ServerPush) => void;
        const sessionEventsGet = vi.fn(async ({ workspace, sessionId, afterSeq }) => ({
            events: [{ ...frame(sessionId, afterSeq + 1), workspace }],
            firstSeq: 1,
            lastSeq: afterSeq + 1,
            resetRequired: false,
        }));
        const sessionPrompt = vi.fn();
        const client = {
            onPush: vi.fn((cb) => {
                push = cb;
                return () => {};
            }),
            onWorkspaceEpochChanged: vi.fn(() => () => {}),
            onConnectionReady: vi.fn((cb) => {
                readyHandlers.add(cb);
                return () => readyHandlers.delete(cb);
            }),
            sessionEventsGet,
            sessionPrompt,
        } as unknown as TacoClient;
        const queryClient = createDesktopQueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>
                <ToastProvider>{children}</ToastProvider>
            </QueryClientProvider>
        );
        const { result } = renderHook(
            () => {
                const ws = useWorkspaces(client);
                useSidecarStream(client, {
                    onAction: ws.dispatch,
                    onSnapshotRequired: ws.restoreSessionSnapshot,
                    getRecoveryTargets: () =>
                        getSessionRecoveryTargets(ws.workspaces, ws.activeCwd),
                    onLogLine: vi.fn(),
                });
                return ws;
            },
            { wrapper },
        );
        const running = {
            ...createSessionState(),
            execution: "running" as const,
            sync: "current" as const,
            historyLoaded: true,
        };
        await act(async () =>
            result.current.dispatchWs({
                type: "INIT",
                workspaces: {
                    "/w": {
                        ...createEmptyWorkspace("/w"),
                        listTotal: 0,
                        activeSession: "A",
                        sessionStatesById: { A: running },
                    },
                    "/other": {
                        ...createEmptyWorkspace("/other"),
                        listTotal: 0,
                        sessionStatesById: { B: running },
                    },
                },
            }),
        );
        await act(async () => result.current.switchWorkspace("/w"));
        await act(async () => {
            push({ ...frame("A", 1), params: { event: { type: "run_start" } } });
            push({
                ...frame("B", 1),
                workspace: asWorkspaceId("/other"),
                params: { event: { type: "run_start" } },
            });
        });
        await act(async () => {
            for (const handler of readyHandlers) handler("same-instance");
        });
        expect(
            sessionEventsGet.mock.calls.map(([request]) => [
                request.workspace,
                request.sessionId,
                request.afterSeq,
            ]),
        ).toEqual([
            ["/w", "A", 1],
            ["/other", "B", 1],
        ]);
        expect(getSessionState(result.current.workspaces["/w"], "A")).toMatchObject({
            execution: "idle",
            sync: "current",
        });
        expect(getSessionState(result.current.workspaces["/other"], "B")).toMatchObject({
            execution: "idle",
            sync: "current",
        });
        expect(sessionPrompt).not.toHaveBeenCalled();
    });

    it("lets B flow while A replay waits, and serializes A live frames behind replay", async () => {
        const slow = deferred<SessionEventsGetResult>();
        const getEvents = vi.fn(async () => slow.promise);
        const h = setup(getEvents);
        h.push(frame("A", 3));
        await flush();
        h.push(frame("A", 4));
        h.push(frame("B", 1));
        await flush();
        expect(
            h.onAction.mock.calls.filter(([a]) => a.type === "EVENT").map(([a]) => a.sid),
        ).toEqual(["B"]);
        slow.resolve(replay([frame("A", 1), frame("A", 2), frame("A", 3)]));
        await flush();
        expect(
            h.onAction.mock.calls.filter(([a]) => a.type === "EVENT").map(([a]) => a.sid),
        ).toEqual(["B", "A", "A", "A", "A"]);
        expect(getEvents).toHaveBeenCalledTimes(1);
    });

    it("proactively reconciles on same-instance reconnect without another push, max two requests", async () => {
        const waits = [deferred<SessionEventsGetResult>(), deferred<SessionEventsGetResult>()];
        const getEvents = vi.fn(
            async () => waits[getEvents.mock.calls.length - 1]?.promise ?? replay([frame("C", 1)]),
        );
        const h = setup(getEvents);
        h.ready();
        await flush();
        expect(getEvents).toHaveBeenCalledTimes(2);
        waits[0]?.resolve(replay([frame("A", 1)]));
        await flush();
        expect(getEvents).toHaveBeenCalledTimes(3);
        waits[1]?.resolve(replay([frame("B", 1)]));
        await flush();
        expect(
            h.onAction.mock.calls
                .filter(([a]) => a.type === "EVENT")
                .map(([a]) => a.sid)
                .sort(),
        ).toEqual(["A", "B", "C"]);
    });

    it("ignores old replay after disconnect and does not let it block the new connection", async () => {
        const slow = deferred<SessionEventsGetResult>();
        const getEvents = vi.fn(async () =>
            getEvents.mock.calls.length === 1 ? slow.promise : replay([]),
        );
        const h = setup(getEvents);
        h.push(frame("A", 3));
        await flush();
        listeners.get("sidecar-exited")?.({ payload: {} });
        h.push(frame("B", 1));
        await flush();
        slow.resolve(replay([frame("A", 1), frame("A", 2), frame("A", 3)]));
        await flush();
        expect(
            h.onAction.mock.calls.filter(([a]) => a.type === "EVENT").map(([a]) => a.sid),
        ).toEqual(["B"]);
    });
    it("fences an unsequenced permission recovery callback from the old connection", async () => {
        const old = deferred<SessionEventsGetResult>();
        const getEvents = vi.fn(async () =>
            getEvents.mock.calls.length === 1 ? old.promise : replay([]),
        );
        const h = setup(getEvents);
        const permission = {
            ...frame("A", 1),
            method: PushMethods.CommandPermissionRequested,
            params: { requestId: "same-id" },
        };
        h.push({ ...permission, seq: undefined });
        await flush();
        h.ready();
        await flush();
        old.resolve(replay([permission]));
        await flush();
        expect(
            h.onAction.mock.calls.filter(([a]) => a.type === "COMMAND_PERMISSION_REQUESTED"),
        ).toEqual([]);
    });
});
