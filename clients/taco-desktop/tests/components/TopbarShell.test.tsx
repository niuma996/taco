import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppTopbar } from "../../src/components/AppTopbar";
import { TopbarContextPill } from "../../src/components/TopbarContextPill";
import { WorkQueuePopover } from "../../src/components/WorkQueuePopover";
import { useTargetCapabilityCounts } from "../../src/hooks/useTargetCapabilityCounts";
import type { WorkspaceState } from "../../src/lib/chat/workspaceReducer";
import { resolveTopbarContext } from "../../src/lib/topbarContext";
import { EMPTY_WORK_STATE } from "../../src/lib/workOverview";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
    useUiLanguage: () => "en",
}));

afterEach(cleanup);

describe("TopbarContextPill", () => {
    it("renders active target label, mode dot, meta, and invokes quick config", async () => {
        const onOpenConfig = vi.fn();
        const user = userEvent.setup({ delay: null });

        render(
            <TopbarContextPill
                mode="bot"
                targetLabel="Researcher"
                meta="@research"
                actionLabel="Configure bot"
                onOpenConfig={onOpenConfig}
            />,
        );

        expect(screen.getByText("Researcher")).toBeDefined();
        expect(screen.getByText("@research")).toBeDefined();
        expect(document.querySelector(".ui-mode-dot--bot")).not.toBeNull();

        await user.click(screen.getByRole("button", { name: "Configure bot" }));
        expect(onOpenConfig).toHaveBeenCalledTimes(1);
    });

    it("disambiguates resolveTopbarContext targetLabel and owning workspace meta", () => {
        const ctx = resolveTopbarContext({
            conversationMode: "workspace",
            activeCwd: "/Users/alice/work/web",
            owningWorkspaceCwd: "/Users/alice/personal/web",
            workspaceCwds: [
                "/Users/alice/work/web",
                "/Users/alice/personal/web",
                "/Users/alice/github/taco",
            ],
            conversations: null,
            bots: [],
            groups: [],
            activeGroupId: null,
            t: (key) => key,
            openConfigModal: vi.fn(),
            openBotGroupDialog: vi.fn(),
        });
        expect(ctx.targetLabel).toBe("work/web");
        expect(ctx.meta).toBe("personal/web");
    });
});

describe("Topbar runtime popovers", () => {
    it("WorkQueuePopover aggregates pending approvals and active work counts in one badge", () => {
        const fakeWs = {
            cwd: "/repo/taco",
            sessions: [{ id: "s1", name: "Main chat", createdAt: 0, updatedAt: 0 }],
            sessionStatesById: {},
            pendingCommandPermissions: {
                "req-1": {
                    requestId: "req-1",
                    sessionId: "s1",
                    command: "rm -rf build",
                    reason: "Needs approval",
                },
            },
        } as unknown as WorkspaceState;

        render(
            <WorkQueuePopover
                open={false}
                onOpenChange={() => {}}
                client={{} as never}
                workspaces={{ "/repo/taco": fakeWs }}
                overview={{
                    state: {
                        ...EMPTY_WORK_STATE,
                        loaded: true,
                        groups: {
                            running: [{ workId: "w-1", status: "running" } as never],
                            attention: [{ workId: "w-2", status: "waiting" } as never],
                            finished: [],
                        },
                    },
                    loading: false,
                    loadingMore: false,
                    error: null,
                    retryingId: null,
                    refresh: vi.fn(),
                    loadMore: vi.fn(),
                    retryDelivery: vi.fn(async () => {}),
                }}
                onResolvePermission={() => {}}
                onOpenSession={() => {}}
            />,
        );

        // 1 pending approval + 1 running work + 1 attention work = 3
        expect(document.querySelector(".topbar-pill-badge")?.textContent).toBe("3");
    });

    it("WorkQueuePopover links to machine-wide schedule management and closes itself", async () => {
        const onOpenChange = vi.fn();
        const onManageSchedules = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(
            <QueryClientProvider
                client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
            >
                <WorkQueuePopover
                    open
                    onOpenChange={onOpenChange}
                    client={{ workList: vi.fn(), workGet: vi.fn() } as never}
                    workspaces={{}}
                    overview={{
                        state: { ...EMPTY_WORK_STATE, loaded: true },
                        loading: false,
                        loadingMore: false,
                        error: null,
                        retryingId: null,
                        refresh: vi.fn(),
                        loadMore: vi.fn(),
                        retryDelivery: vi.fn(async () => {}),
                    }}
                    onResolvePermission={() => {}}
                    onOpenSession={() => {}}
                    onManageSchedules={onManageSchedules}
                />
            </QueryClientProvider>,
        );
        await user.click(await screen.findByRole("button", { name: /schedules\.manageSchedules/ }));
        expect(onOpenChange).toHaveBeenCalledWith(false);
        expect(onManageSchedules).toHaveBeenCalledTimes(1);
    });

    it("WorkQueuePopover jumps to the approval source session and closes itself", async () => {
        const onOpenChange = vi.fn();
        const onOpenSession = vi.fn();
        const user = userEvent.setup({ delay: null });
        const fakeWs = {
            cwd: "/repo/taco",
            sessions: [{ id: "parent-1", name: "Main chat", createdAt: 0, updatedAt: 0 }],
            sessionStatesById: {},
            pendingCommandPermissions: {
                "req-1": {
                    requestId: "req-1",
                    sessionId: "child-9",
                    displaySessionId: "parent-1",
                    command: "rm -rf build",
                    reason: "Needs approval",
                    evaluation: {
                        risk: "high",
                        reason: "Needs approval",
                        matchedList: "none",
                        persistentAllowed: true,
                    },
                },
            },
        } as unknown as WorkspaceState;

        render(
            <QueryClientProvider
                client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
            >
                <WorkQueuePopover
                    open
                    onOpenChange={onOpenChange}
                    client={{ workList: vi.fn(), workGet: vi.fn() } as never}
                    workspaces={{ "/repo/taco": fakeWs }}
                    overview={{
                        state: { ...EMPTY_WORK_STATE, loaded: true },
                        loading: false,
                        loadingMore: false,
                        error: null,
                        retryingId: null,
                        refresh: vi.fn(),
                        loadMore: vi.fn(),
                        retryDelivery: vi.fn(async () => {}),
                    }}
                    onResolvePermission={() => {}}
                    onOpenSession={onOpenSession}
                />
            </QueryClientProvider>,
        );

        await user.click(await screen.findByRole("button", { name: /Main chat/ }));
        expect(onOpenChange).toHaveBeenCalledWith(false);
        expect(onOpenSession).toHaveBeenCalledWith({
            workspace: "/repo/taco",
            sessionId: "parent-1",
        });
    });
});

describe("useTargetCapabilityCounts", () => {
    it("fetches and aggregates effective counts for agents, skills, memory, and tools", async () => {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        });
        const client = {
            agentsList: vi.fn(async () => ({
                agents: [
                    { agentType: "a1", scope: "global" },
                    { agentType: "a2", scope: "workspace" },
                ],
            })),
            skillsList: vi.fn(async () => ({
                skills: [{ name: "s1", scope: "global" }],
            })),
            memoryList: vi.fn(async () => ({
                enabled: true,
                memoryContent: "",
                memoryHash: "h",
                topics: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
            })),
            toolsList: vi.fn(async () => ({
                tools: [{ name: "read" }, { name: "write" }, { name: "shell" }, { name: "grep" }],
            })),
            callProcess: vi.fn(async () => ({
                jobs: [
                    {
                        id: "j1",
                        name: "Enabled here",
                        schedule: { kind: "cron", expr: "0 9 * * *" },
                        command: "agent.invoke",
                        args: { workspace: "/repo/taco", prompt: "a" },
                        enabled: true,
                        run_on_startup: false,
                    },
                    {
                        id: "j2",
                        name: "Broken here",
                        schedule: { kind: "cron", expr: "0 9 * * *" },
                        command: "agent.invoke",
                        args: { workspace: "/repo/taco", prompt: "b" },
                        enabled: true,
                        run_on_startup: false,
                    },
                    {
                        id: "j3",
                        name: "Disabled here",
                        schedule: { kind: "cron", expr: "0 9 * * *" },
                        command: "agent.invoke",
                        args: { workspace: "/repo/taco", prompt: "c" },
                        enabled: false,
                        run_on_startup: false,
                    },
                    {
                        id: "j4",
                        name: "Other target",
                        schedule: { kind: "cron", expr: "0 9 * * *" },
                        command: "agent.invoke",
                        args: { workspace: "/repo/other", prompt: "d" },
                        enabled: true,
                        run_on_startup: false,
                    },
                    {
                        id: "memory-dream",
                        name: "Dream",
                        schedule: { kind: "cron", expr: "0 4 * * *" },
                        command: "memory.dream",
                        builtin: true,
                        args: {},
                        enabled: true,
                        run_on_startup: true,
                    },
                ],
            })),
        };

        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );

        const { result } = renderHook(
            () => useTargetCapabilityCounts(client as never, "/repo/taco"),
            { wrapper },
        );

        await waitFor(() => {
            expect(result.current.loading).toBe(false);
            expect(result.current.tools).toBe(4);
        });

        expect(result.current.agents).toBe(2);
        expect(result.current.skills).toBe(1);
        expect(result.current.memory).toBe(3);
        expect(result.current.tools).toBe(4);
        expect(result.current.schedules).toBe(2);
        expect(result.current.schedulesHasAlert).toBe(false);
    });

    it("counts only the definitions in effect, not the ones a layer shadows", async () => {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        });
        const client = {
            agentsList: vi.fn(async () => ({
                agents: [
                    { agentType: "a1", scope: "workspace" },
                    { agentType: "a1", scope: "global", shadowed: true },
                ],
            })),
            skillsList: vi.fn(async () => ({
                skills: [
                    { name: "s1", scope: "workspace" },
                    { name: "s1", scope: "global", shadowed: true },
                ],
            })),
            memoryList: vi.fn(async () => ({
                enabled: true,
                memoryContent: "",
                memoryHash: "h",
                topics: [{ id: "m1" }],
            })),
            toolsList: vi.fn(async () => ({
                tools: [{ name: "read" }, { name: "write" }],
            })),
            callProcess: vi.fn(async () => ({
                jobs: [
                    {
                        id: "broken",
                        name: "Broken",
                        schedule: { kind: "cron", expr: "0 9 * * *" },
                        command: "agent.invoke",
                        args: { workspace: "/repo/taco", prompt: "x" },
                        enabled: false,
                        disabled_reason: "disabled after 5 consecutive failure(s)",
                        run_on_startup: false,
                    },
                ],
            })),
        };

        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        );

        const { result } = renderHook(
            () => useTargetCapabilityCounts(client as never, "/repo/taco"),
            { wrapper },
        );

        await waitFor(() => {
            expect(result.current.loading).toBe(false);
        });

        expect(result.current.agents).toBe(1);
        expect(result.current.skills).toBe(1);
        expect(result.current.tools).toBe(2);
        expect(result.current.schedules).toBe(0);
        expect(result.current.schedulesHasAlert).toBe(true);
    });
});

describe("AppTopbar memoization", () => {
    it("skips re-rendering when parent updates without changing topbar props", async () => {
        let labelReads = 0;
        const topbarContext = {
            get targetLabel() {
                labelReads += 1;
                return "taco";
            },
            meta: undefined,
            actionLabel: "Configure",
            actionDisabled: false,
            onOpenConfig: vi.fn(),
        };
        const baseProps = {
            client: {} as never,
            sidebarCollapsed: false,
            onToggleSidebar: vi.fn(),
            hasUpdateBadge: false,
            onOpenConfigModal: vi.fn(),
            conversationMode: "workspace" as const,
            onModeChange: vi.fn(),
            channelAvailability: { canUseChannels: false, hasConnected: false, settled: true },
            topbarContext,
            activeCwd: "/repo/taco",
            activeSid: "s1",
            activePlanState: null,
            pendingPermissions: [],
            workspaceCwds: ["/repo/taco"],
            hiddenWorkspaceCwds: new Set<string>(),
            notifications: [],
            workOverview: {
                state: { ...EMPTY_WORK_STATE, loaded: true },
                loading: false,
                loadingMore: false,
                error: null,
                retryingId: null,
                refresh: vi.fn(),
                loadMore: vi.fn(),
                retryDelivery: vi.fn(async () => {}),
            },
            workQueuePopoverOpen: false,
            onWorkQueuePopoverOpenChange: vi.fn(),
            onResolvePermission: vi.fn(async () => {}),
            onOpenSessionTarget: vi.fn(),
            onDismissNotification: vi.fn(),
            onClearNotifications: vi.fn(),
            onNewNotification: vi.fn(),
        };

        function Host() {
            const [tick, setTick] = useState(0);
            return (
                <>
                    <button type="button" onClick={() => setTick((n) => n + 1)}>
                        tick-{tick}
                    </button>
                    <AppTopbar {...baseProps} />
                </>
            );
        }

        const user = userEvent.setup({ delay: null });
        render(
            <QueryClientProvider
                client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
            >
                <Host />
            </QueryClientProvider>,
        );
        const initialReads = labelReads;
        expect(initialReads).toBeGreaterThan(0);

        await user.click(screen.getByRole("button", { name: "tick-0" }));
        expect(screen.getByRole("button", { name: "tick-1" })).toBeDefined();
        expect(labelReads).toBe(initialReads);
    });
});
