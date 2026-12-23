import {
    asSessionId,
    type BotProfile,
    type ImConversationEntry,
    makeBotCwd,
    makeImCwd,
} from "@taco-ai/protocol";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
    type UseConversationModeNavigationInput,
    useConversationModeNavigation,
} from "../../src/hooks/useConversationModeNavigation";
import { createEmptyWorkspace, type WorkspaceState } from "../../src/lib/chat/workspaceReducer";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import type { WorkspaceMode } from "../../src/lib/conversationMode";
import { createLatestRequestGuard } from "../../src/lib/latestRequest";

function makeBot(id: string, defaultDmSessionId?: string): BotProfile {
    return {
        id,
        name: id,
        handle: id,
        description: "",
        toolsPolicy: { fsTools: "allow", shell: "allow", subagents: "allow" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
        ...(defaultDmSessionId ? { defaultDmSessionId: asSessionId(defaultDmSessionId) } : {}),
    };
}

function makeConversation(
    channelId: string,
    chatId: string,
    lastUsedAt: number,
    sessionId = `s-${chatId}`,
): ImConversationEntry {
    return {
        channelId,
        peerId: "peer",
        chatId,
        chatType: "single",
        sessionId: asSessionId(sessionId),
        lastUsedAt,
    };
}

function setup(overrides: Partial<UseConversationModeNavigationInput> = {}) {
    const guard = createLatestRequestGuard();
    const enterWorkspaceDraft = vi.fn(async () => true);
    const openImConversation = vi.fn(async () => true);
    const openBotWorkspace = vi.fn(async () => true);
    const refreshConversations = vi.fn(async () => {});
    const refreshBots = vi.fn(async () => ({
        bots: [] as readonly BotProfile[],
        dmActivityByBotId: {} as Readonly<Record<string, number>> | undefined,
    }));
    const setActiveGroupId = vi.fn();
    const client = {
        sessionList: vi.fn(async () => ({ workspace: "", sessions: [], total: 0 })),
    } as unknown as TacoClient;

    const initialWorkspaces: Record<string, WorkspaceState> = overrides.workspaces ?? {
        "/repo-a": createEmptyWorkspace("/repo-a"),
        "/repo-b": createEmptyWorkspace("/repo-b"),
    };

    const hook = renderHook(
        (props: Partial<UseConversationModeNavigationInput>) => {
            const { conversationMode: initialMode = "workspace", ...rest } = props;
            const [mode, setMode] = useState<WorkspaceMode>(initialMode);
            const nav = useConversationModeNavigation({
                client,
                setConversationMode: setMode,
                startupMode: undefined,
                startupReady: true,
                activeCwd: "/repo-a",
                workspaces: initialWorkspaces,
                visibleWorkspaceCwds: Object.keys(initialWorkspaces),
                conversations: [],
                conversationsError: null,
                refreshConversations,
                botSettled: true,
                refreshBots,
                setActiveGroupId,
                uiLanguage: "en",
                enterWorkspaceDraft,
                openImConversation,
                openBotWorkspace,
                beginSessionOpenRequest: () => guard.begin(),
                invalidateSessionOpenRequest: () => guard.invalidate(),
                targetMatchesMode: true,
                ...rest,
                conversationMode: mode,
            });
            return { mode, setMode, nav };
        },
        { initialProps: overrides },
    );

    return {
        ...hook,
        enterWorkspaceDraft,
        openImConversation,
        openBotWorkspace,
        refreshConversations,
        refreshBots,
        setActiveGroupId,
        client,
        guard,
    };
}

describe("useConversationModeNavigation", () => {
    it("resets channelFilter and opens the most recently active IM conversation on cross-mode entry", async () => {
        const older = makeConversation("feishu", "chat-1", 100, "s1");
        const newer = makeConversation("telegram", "chat-2", 500, "s2");
        const h = setup({ conversations: [older, newer] });

        act(() => h.result.current.nav.setChannelFilter("feishu"));
        expect(h.result.current.nav.channelFilter).toBe("feishu");

        act(() => h.result.current.nav.selectConversationMode("im"));

        expect(h.result.current.mode).toBe("im");
        expect(h.result.current.nav.channelFilter).toBeNull();
        await waitFor(() =>
            expect(h.openImConversation).toHaveBeenCalledWith(
                makeImCwd("telegram", "peer", "chat-2"),
                "s2",
                expect.any(Function),
                { rollbackOnFailure: false },
            ),
        );
    });

    it("treats repeating the current mode as a no-op and ignores background conversation updates", async () => {
        const c1 = makeConversation("tg", "1", 100, "s1");
        const c2 = makeConversation("tg", "2", 900, "s2");
        const h = setup({ conversations: [c1] });

        act(() => h.result.current.nav.selectConversationMode("im"));
        await waitFor(() => expect(h.openImConversation).toHaveBeenCalledTimes(1));

        // Repeat click on current mode is a no-op.
        act(() => h.result.current.nav.selectConversationMode("im"));
        await waitFor(() => expect(h.openImConversation).toHaveBeenCalledTimes(1));

        // Arriving background message updates list without jumping.
        h.rerender({ conversations: [c1, c2] });
        expect(h.openImConversation).toHaveBeenCalledTimes(1);
    });

    it("opens the bot with the newest verified main DM directly without onboarding", async () => {
        const alpha = makeBot("alpha", "dm-a");
        const beta = makeBot("beta", "dm-b");
        const h = setup({
            botSettled: true,
            refreshBots: vi.fn(async () => ({
                bots: [alpha, beta],
                dmActivityByBotId: { alpha: 100, beta: 900 },
            })),
        });

        act(() => h.result.current.nav.selectConversationMode("bot"));

        await waitFor(() =>
            expect(h.openBotWorkspace).toHaveBeenCalledWith(
                makeBotCwd("beta"),
                asSessionId("dm-b"),
                expect.any(Function),
                { rollbackOnFailure: false },
            ),
        );
    });

    it("falls back to first bot with onboard:true when no main DM activity exists", async () => {
        const alpha = makeBot("alpha");
        const beta = makeBot("beta");
        const h = setup({
            botSettled: true,
            refreshBots: vi.fn(async () => ({
                bots: [alpha, beta],
                dmActivityByBotId: {},
            })),
        });

        act(() => h.result.current.nav.selectConversationMode("bot"));

        await waitFor(() =>
            expect(h.openBotWorkspace).toHaveBeenCalledWith(
                makeBotCwd("alpha"),
                undefined,
                expect.any(Function),
                { onboard: true, uiLocale: "en", rollbackOnFailure: false },
            ),
        );
    });

    it("waits for conversations first load (null) and botSettled before treating empty as final", async () => {
        const h = setup({ conversations: null });

        act(() => h.result.current.nav.selectConversationMode("im"));
        expect(h.result.current.nav.modeNavState).toEqual({ mode: "im", status: "resolving" });
        expect(h.openImConversation).not.toHaveBeenCalled();

        h.rerender({ conversations: [] });
        await waitFor(() =>
            expect(h.result.current.nav.modeNavState).toEqual({ mode: "im", status: "idle" }),
        );
        expect(h.openImConversation).not.toHaveBeenCalled();
    });

    it("stays in the requested mode with retryable error when opening fails", async () => {
        const c1 = makeConversation("tg", "1", 100, "s1");
        const openImConversation = vi.fn(async () => false);
        const h = setup({
            conversations: [c1],
            openImConversation,
        });

        act(() => h.result.current.nav.selectConversationMode("im"));
        await waitFor(() =>
            expect(h.result.current.nav.modeNavState).toEqual({ mode: "im", status: "error" }),
        );
        expect(h.result.current.mode).toBe("im");

        openImConversation.mockResolvedValueOnce(true);
        act(() => h.result.current.nav.retryModeNavigation());
        await waitFor(() =>
            expect(h.result.current.nav.modeNavState).toEqual({ mode: "im", status: "idle" }),
        );
    });

    it("returns to the last used real workspace draft and falls back if removed", async () => {
        const h = setup({ activeCwd: "/repo-b" });

        act(() => h.result.current.nav.selectConversationMode("im"));
        await waitFor(() => expect(h.result.current.mode).toBe("im"));

        act(() => h.result.current.nav.selectConversationMode("workspace"));
        await waitFor(() =>
            expect(h.enterWorkspaceDraft).toHaveBeenCalledWith("/repo-b", expect.any(Function)),
        );

        // If the remembered workspace disappears, fall back to the first visible workspace.
        h.rerender({
            activeCwd: "im://tg/peer/1",
            workspaces: { "/repo-a": createEmptyWorkspace("/repo-a") },
            visibleWorkspaceCwds: ["/repo-a"],
        });
        act(() => h.result.current.nav.selectConversationMode("im"));
        act(() => h.result.current.nav.selectConversationMode("workspace"));
        await waitFor(() =>
            expect(h.enterWorkspaceDraft).toHaveBeenLastCalledWith("/repo-a", expect.any(Function)),
        );
    });

    it("invalidates slow bot resolution when user switches away quickly", async () => {
        let resolveBots!: (value: {
            bots: readonly BotProfile[];
            dmActivityByBotId: Readonly<Record<string, number>> | undefined;
        }) => void;
        const alpha = makeBot("alpha", "dm-a");
        const h = setup({
            botSettled: true,
            refreshBots: vi.fn<UseConversationModeNavigationInput["refreshBots"]>(
                () =>
                    new Promise((resolve) => {
                        resolveBots = resolve;
                    }),
            ),
        });

        act(() => h.result.current.nav.selectConversationMode("bot"));
        act(() => h.result.current.nav.selectConversationMode("workspace"));

        await act(async () => {
            resolveBots({ bots: [alpha], dmActivityByBotId: { alpha: 123 } });
        });

        expect(h.openBotWorkspace).not.toHaveBeenCalled();
        expect(h.result.current.mode).toBe("workspace");
    });

    it("applies cold-start startupMode once when initial target does not match", async () => {
        const c1 = makeConversation("tg", "1", 100, "s1");
        const h = setup({
            conversationMode: "im",
            startupMode: "im",
            startupReady: true,
            targetMatchesMode: false,
            activeCwd: "/repo-a",
            conversations: [c1],
        });

        await waitFor(() =>
            expect(h.openImConversation).toHaveBeenCalledWith(
                makeImCwd("tg", "peer", "1"),
                "s1",
                expect.any(Function),
                { rollbackOnFailure: false },
            ),
        );
    });

    it("retries refreshBots and opens main DM after an initial bot-mode error", async () => {
        const alpha = makeBot("alpha", "dm-a");
        const refreshBots = vi
            .fn<UseConversationModeNavigationInput["refreshBots"]>()
            .mockRejectedValueOnce(new Error("bots unreachable"))
            .mockResolvedValueOnce({
                bots: [alpha],
                dmActivityByBotId: { alpha: 500 },
            });
        const h = setup({
            botSettled: true,
            refreshBots,
        });

        act(() => h.result.current.nav.selectConversationMode("bot"));
        await waitFor(() =>
            expect(h.result.current.nav.modeNavState).toEqual({
                mode: "bot",
                status: "error",
                error: "bots unreachable",
            }),
        );
        expect(h.result.current.mode).toBe("bot");
        expect(refreshBots).toHaveBeenCalledTimes(1);

        act(() => h.result.current.nav.retryModeNavigation());
        await waitFor(() =>
            expect(h.openBotWorkspace).toHaveBeenCalledWith(
                makeBotCwd("alpha"),
                asSessionId("dm-a"),
                expect.any(Function),
                { rollbackOnFailure: false },
            ),
        );
        expect(refreshBots).toHaveBeenCalledTimes(2);
        expect(h.result.current.nav.modeNavState).toEqual({ mode: "bot", status: "idle" });
    });

    it("invalidates an in-flight IM auto-open when mode changes externally", async () => {
        let capturedIsCurrent!: () => boolean;
        const c1 = makeConversation("tg", "1", 100, "s1");
        const openImConversation = vi.fn(
            (_cwd: string, _sid: string, isCurrent?: () => boolean) => {
                if (isCurrent) capturedIsCurrent = isCurrent;
                return new Promise<boolean>(() => {});
            },
        );
        const h = setup({
            conversationMode: "im",
            startupMode: "im",
            startupReady: true,
            targetMatchesMode: false,
            activeCwd: "/repo-a",
            conversations: [c1],
            openImConversation,
        });

        await waitFor(() => expect(openImConversation).toHaveBeenCalledTimes(1));
        expect(capturedIsCurrent()).toBe(true);

        // Simulate external downgrade (e.g. useConversationMode falling back to workspace).
        act(() => h.result.current.setMode("workspace"));
        await waitFor(() => expect(capturedIsCurrent()).toBe(false));
    });

    it("invalidates the active request token when cancelPendingModeNavigation is called", async () => {
        let capturedIsCurrent!: () => boolean;
        const c1 = makeConversation("tg", "1", 100, "s1");
        const openImConversation = vi.fn(
            (_cwd: string, _sid: string, isCurrent?: () => boolean) => {
                if (isCurrent) capturedIsCurrent = isCurrent;
                return new Promise<boolean>(() => {});
            },
        );
        const h = setup({ conversations: [c1], openImConversation });

        act(() => h.result.current.nav.selectConversationMode("im"));
        await waitFor(() => expect(openImConversation).toHaveBeenCalledTimes(1));
        expect(capturedIsCurrent()).toBe(true);

        act(() => h.result.current.nav.cancelPendingModeNavigation());
        expect(capturedIsCurrent()).toBe(false);
        expect(h.result.current.nav.modeNavState).toEqual({ mode: "im", status: "idle" });
    });

    it("enters retryable error instead of spinning forever when bot transport is unavailable", async () => {
        const refreshBots = vi.fn(async () => {
            throw new Error("Bot service transport is not ready");
        });
        const h = setup({
            botSettled: false,
            transportUnavailable: true,
            refreshBots,
        });

        act(() => h.result.current.nav.selectConversationMode("bot"));
        await waitFor(() =>
            expect(h.result.current.nav.modeNavState).toEqual({
                mode: "bot",
                status: "error",
                error: "Bot service transport is not ready",
            }),
        );
        expect(h.result.current.mode).toBe("bot");
    });
});
