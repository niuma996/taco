import type { GitInspectResult } from "@taco-ai/protocol";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorktrees } from "../../src/hooks/useWorktrees";
import { queryWrapper } from "../helpers/queryWrapper";

describe("useWorktrees", () => {
    const result = {
        status: "repository" as const,
        repository: {
            checkoutRoot: "/project",
            gitDir: "/project/.git",
            commonDir: "/project/.git",
            isBare: false,
            headOid: "abc",
            branch: "main",
        },
        worktrees: [
            {
                path: "/project",
                branch: "main",
                headOid: "abc",
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
            },
        ],
    };

    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
        focusManager.setFocused(undefined);
    });

    describe("useWorktrees", () => {
        it("loads a project inventory only for enabled filesystem workspaces", async () => {
            const client = { worktreeList: vi.fn().mockResolvedValue(result) };
            const { wrapper } = queryWrapper();
            const view = renderHook(({ cwd, active }) => useWorktrees(client, cwd, active), {
                wrapper,
                initialProps: { cwd: "/project", active: true },
            });
            await waitFor(() => expect(view.result.current.data).toEqual(result));
            expect(client.worktreeList).toHaveBeenCalledExactlyOnceWith({ workspace: "/project" });
            view.rerender({ cwd: "im://channel/chat", active: true });
            expect(view.result.current.data).toBeNull();
            view.rerender({ cwd: "/project", active: false });
            expect(view.result.current.data).toBeNull();
            expect(client.worktreeList).toHaveBeenCalledTimes(1);
        });

        it("keeps the new workspace inventory when an older request resolves last", async () => {
            let complete!: (value: typeof result) => void;
            const newer = {
                ...result,
                repository: { ...result.repository, checkoutRoot: "/other" },
            };
            const client = {
                worktreeList: vi
                    .fn()
                    .mockImplementationOnce(
                        () =>
                            new Promise<typeof result>((resolve) => {
                                complete = resolve;
                            }),
                    )
                    .mockResolvedValue(newer),
            };
            const { wrapper } = queryWrapper();
            const view = renderHook(({ cwd }) => useWorktrees(client, cwd), {
                wrapper,
                initialProps: { cwd: "/project" },
            });
            await waitFor(() => expect(client.worktreeList).toHaveBeenCalledTimes(1));
            view.rerender({ cwd: "/other" });
            await waitFor(() => expect(view.result.current.data).toEqual(newer));
            await act(async () => complete(result));
            expect(view.result.current.data).toEqual(newer);
        });

        it("keeps loaded inventory visible during a background refresh", async () => {
            const client = { worktreeList: vi.fn().mockResolvedValue(result) };
            const { wrapper } = queryWrapper();
            const view = renderHook(() => useWorktrees(client, "/project"), { wrapper });
            await waitFor(() => expect(view.result.current.data).toEqual(result));
            let resolve!: (value: typeof result) => void;
            client.worktreeList.mockImplementationOnce(
                () =>
                    new Promise<typeof result>((done) => {
                        resolve = done;
                    }),
            );
            await act(async () => {
                focusManager.setFocused(false);
                focusManager.setFocused(true);
            });
            await waitFor(() => expect(view.result.current.refreshing).toBe(true));
            expect(view.result.current.data).toEqual(result);
            await act(async () => resolve(result));
        });
    });
});

describe("useLinkedWorktreePaths", () => {
    afterEach(cleanup);

    describe("useLinkedWorktreePaths", () => {
        it("derives hidden paths from each workspace's own Git identity", async () => {
            const { useLinkedWorktreePaths } = await import("../../src/hooks/useGitWorkspace");

            const main: GitInspectResult = {
                status: "repository",
                repository: {
                    checkoutRoot: "/repo/main",
                    gitDir: "/repo/main/.git",
                    commonDir: "/repo/main/.git",
                    isBare: false,
                    headOid: "abc",
                    branch: "main",
                },
                changes: [],
            };
            const linked: GitInspectResult = {
                ...main,
                repository: {
                    ...main.repository,
                    checkoutRoot: "/repo/main/.taco/worktrees/settings-visual-refinement",
                    gitDir: "/repo/main/.git/worktrees/settings-visual-refinement",
                },
            };
            const results: Record<string, GitInspectResult> = {
                "/repo/main": main,
                "/repo/main/.taco/worktrees/settings-visual-refinement": linked,
                "/repo/other": { status: "not_repository" },
            };
            const client = {
                gitInspect: vi.fn(({ workspace }: { workspace: string }) =>
                    Promise.resolve(results[workspace] ?? { status: "not_repository" }),
                ),
            };
            const { wrapper } = queryWrapper();
            const view = renderHook(
                () =>
                    useLinkedWorktreePaths(client, {
                        "/repo/main": {},
                        "/repo/main/.taco/worktrees/settings-visual-refinement": {},
                        "/repo/other": {},
                        "im://wecom/alice/chat": {},
                    }),
                { wrapper },
            );

            await waitFor(() => expect(view.result.current.size).toBe(1));
            expect(
                view.result.current.has("/repo/main/.taco/worktrees/settings-visual-refinement"),
            ).toBe(true);
            expect(view.result.current.has("/repo/main")).toBe(false);
            expect(client.gitInspect).toHaveBeenCalledTimes(3);
            expect(client.gitInspect).not.toHaveBeenCalledWith({
                workspace: "im://wecom/alice/chat",
            });
        });

        it("retries a transient inspection failure instead of misclassifying the worktree", async () => {
            const { useLinkedWorktreePaths } = await import("../../src/hooks/useGitWorkspace");
            const treeCwd = "/repo/main/.taco/worktrees/settings-visual-refinement";
            const main: GitInspectResult = {
                status: "repository",
                repository: {
                    checkoutRoot: "/repo/main",
                    gitDir: "/repo/main/.git",
                    commonDir: "/repo/main/.git",
                    isBare: false,
                    headOid: "abc",
                    branch: "main",
                },
                changes: [],
            };
            const linked: GitInspectResult = {
                ...main,
                repository: {
                    ...main.repository,
                    checkoutRoot: treeCwd,
                    gitDir: "/repo/main/.git/worktrees/settings-visual-refinement",
                },
            };
            let attempts = 0;
            const client = {
                gitInspect: vi.fn(({ workspace }: { workspace: string }) => {
                    if (workspace !== treeCwd) return Promise.resolve(main);
                    attempts += 1;
                    return attempts === 1
                        ? Promise.reject(new Error("sidecar not ready"))
                        : Promise.resolve(linked);
                }),
            };
            const queryClient = new QueryClient({
                defaultOptions: { queries: { retryDelay: 0, gcTime: Infinity } },
            });
            const wrapper = ({ children }: { children: ReactNode }) => (
                <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
            );
            const view = renderHook(
                () => useLinkedWorktreePaths(client, { "/repo/main": {}, [treeCwd]: {} }),
                { wrapper },
            );

            await waitFor(() => expect(view.result.current.has(treeCwd)).toBe(true));
            expect(attempts).toBe(2);
        });
    });
});
