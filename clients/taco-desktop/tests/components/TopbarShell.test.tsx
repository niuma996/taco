import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckpointsPopover } from "../../src/components/CheckpointsPopover";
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
    it("CheckpointsPopover opens and closes itself when jumping to a checkpoint session", async () => {
        const onOpenChange = vi.fn();
        const onOpenSession = vi.fn();
        const user = userEvent.setup({ delay: null });

        render(
            <CheckpointsPopover
                open
                onOpenChange={onOpenChange}
                checkpoints={{
                    data: {
                        enabled: true,
                        checkpoints: [
                            {
                                id: "cp-1",
                                sessionId: "sess-other",
                                label: "Before refactor",
                                createdAt: new Date(Date.now() - 60_000).toISOString(),
                                files: [{ path: "/repo/a.ts", existed: true }],
                            },
                        ],
                    },
                    loading: false,
                    error: null,
                    restoringId: null,
                    refresh: vi.fn(),
                    restore: vi.fn(async () => ({ ok: true as const })),
                }}
                hasActiveSession
                activeSessionId="sess-current"
                sessions={[
                    {
                        id: "sess-other",
                        name: "Other session",
                        createdAt: "2026-12-08T00:00:00.000Z",
                        updatedAt: "2026-12-08T00:00:00.000Z",
                    },
                ]}
                onOpenSession={onOpenSession}
            />,
        );

        await user.click(screen.getByRole("button", { name: "checkpoints.openSession" }));
        expect(onOpenChange).toHaveBeenCalledWith(false);
        expect(onOpenSession).toHaveBeenCalledWith("sess-other");
    });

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
    });
});
