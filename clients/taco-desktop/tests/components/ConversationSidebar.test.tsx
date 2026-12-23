import { makeImCwd } from "@taco-ai/protocol";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UseCheckpointsPaneResult } from "../../src/hooks/useCheckpointsPane";
import type {
    UseSessionSearchesResult,
    UseSessionSearchResult,
} from "../../src/hooks/useSessionSearch";
import { conversationActivityKey } from "../../src/lib/chat/conversationActivity";
import { createSessionState } from "../../src/lib/chat/sessionState";
import { createEmptyWorkspace } from "../../src/lib/chat/workspaceReducer";
import {
    ConversationSidebar as Sidebar,
    type ConversationSidebarProps as SidebarProps,
} from "../../src/views/ConversationSidebar";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
    useUiLanguage: () => "en",
}));

afterEach(cleanup);

function searchResult(overrides: Partial<UseSessionSearchResult> = {}): UseSessionSearchResult {
    return {
        query: "",
        setQuery: vi.fn(),
        pending: false,
        sessions: [],
        failed: false,
        loading: false,
        loadMore: vi.fn(),
        refresh: vi.fn(),
        ...overrides,
    };
}

function searchesFor(
    results: Record<string, UseSessionSearchResult> = {},
): UseSessionSearchesResult {
    return {
        forWorkspace: (cwd) => results[cwd] ?? searchResult(),
    };
}

function props(overrides: Partial<SidebarProps> = {}): SidebarProps {
    const first = createEmptyWorkspace("/repo/one", true);
    const second = createEmptyWorkspace("/repo/two");
    first.sessions = [{ id: "same-id", name: "First chat", createdAt: "2026-01-01" }];
    first.activeSession = "same-id";
    second.sessions = [{ id: "same-id", name: "Second chat", createdAt: "2026-01-01" }];
    return {
        mode: "workspace",
        workspaces: { [first.cwd]: first, [second.cwd]: second },
        activeCwd: first.cwd,
        conversations: [
            {
                channelId: "wecom",
                peerId: "alice",
                chatId: "chat-1",
                sessionId: "im-1",
                chatType: "group",
                lastUsedAt: 1,
            },
            {
                channelId: "feishu",
                peerId: "bob",
                chatId: "chat-2",
                sessionId: "im-2",
                chatType: "group",
                lastUsedAt: 2,
            },
        ],
        conversationsLoading: false,
        conversationsError: null,
        searches: searchesFor(),
        onOpenSession: vi.fn(),
        onSelectWorkspace: vi.fn(),
        onLoadWorkspace: vi.fn().mockResolvedValue(undefined),
        onLoadMore: vi.fn(),
        onDelete: vi.fn(),
        onRemoveWorkspace: vi.fn(),
        onRename: vi.fn(),
        onNewSession: vi.fn(),
        onOpenFolder: vi.fn(),
        onManageAssociations: vi.fn(),
        onRetryConversations: vi.fn(),
        onManageChannels: vi.fn(),
        checkpoints: {
            data: null,
            loading: false,
            error: null,
            restoringId: null,
            refresh: vi.fn(),
            restore: vi.fn(),
        } as UseCheckpointsPaneResult,
        runInFlight: false,
        onLocateCheckpointMessage: vi.fn(async () => true),
        ...overrides,
    };
}

describe("Sidebar conversation groups", () => {
    it("shows primary conversation/checkpoint tabs and switches sessions without leaving checkpoints", async () => {
        const input = props();
        input.workspaces["/repo/one"]?.sessions.push({
            id: "other-id",
            name: "Other chat",
            createdAt: "2026-01-02",
        });
        input.checkpoints.data = {
            enabled: true,
            checkpoints: [
                {
                    id: "cp-1",
                    sessionId: "same-id",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    label: "turn 1",
                    files: [],
                },
            ],
        };
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });

        await user.click(screen.getByRole("tab", { name: "checkpoints.title" }));
        expect(
            screen.getByRole("tab", { name: "checkpoints.title" }).getAttribute("aria-selected"),
        ).toBe("true");
        expect(screen.getByRole("button", { name: /checkpoints\.turnLabel/ })).toBeTruthy();
        await user.click(screen.getByRole("combobox", { name: "checkpoints.selectSession" }));
        await user.click(screen.getByRole("option", { name: "Other chat" }));
        expect(input.onOpenSession).toHaveBeenCalledWith({
            workspace: "/repo/one",
            sessionId: "other-id",
        });
        expect(screen.getByRole("tab", { name: "checkpoints.title" })).toBeTruthy();
    });

    it("opens checkpoints from a session row and expands the latest entry", async () => {
        const input = props();
        input.checkpoints.data = {
            enabled: true,
            checkpoints: [
                {
                    id: "cp-1",
                    sessionId: "same-id",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    label: "turn 1",
                    files: [],
                },
            ],
        };
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        const one = screen.getByRole("region", { name: "one" });

        await user.click(within(one).getByRole("button", { name: "session.moreActions" }));
        await user.click(screen.getByRole("menuitem", { name: "checkpoints.view" }));

        expect(input.onOpenSession).toHaveBeenCalledWith({
            workspace: "/repo/one",
            sessionId: "same-id",
        });
        expect(
            screen.getByRole("tab", { name: "checkpoints.title" }).getAttribute("aria-selected"),
        ).toBe("true");
        expect(
            screen
                .getByRole("button", { name: /checkpoints\.turnLabel/ })
                .getAttribute("aria-expanded"),
        ).toBe("true");
    });

    it("names the header after the mode and keeps only the open-folder action on top", async () => {
        const input = props();
        const { rerender } = render(<Sidebar {...input} />);
        expect(screen.getByText("workspaceMode.workspace")).toBeTruthy();
        const user = userEvent.setup({ delay: null });
        await user.click(screen.getByRole("button", { name: "conversationNav.openFolder" }));
        expect(input.onOpenFolder).toHaveBeenCalledOnce();

        rerender(<Sidebar {...input} mode="im" />);
        expect(screen.getByText("workspaceMode.im")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "conversationNav.openFolder" })).toBeNull();
    });

    it("puts new-session and search on the row and associations inside the more menu", async () => {
        const input = props({ onConfigureWorkspace: vi.fn() });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        // Group "one" is active and expanded by default.
        const one = screen.getByRole("region", { name: "one" });
        await user.click(within(one).getByRole("button", { name: "session.newChat" }));
        expect(input.onNewSession).toHaveBeenCalledWith("/repo/one");
        expect(
            within(one).queryByRole("button", { name: "activity.manageAssociations" }),
        ).toBeNull();
        expect(within(one).queryByRole("button", { name: "shell.configureTarget" })).toBeNull();
        expect(within(one).getByRole("button", { name: "pane.searchLabel" })).toBeTruthy();

        await user.click(within(one).getByRole("button", { name: "workspaceRemoval.moreActions" }));
        await user.click(screen.getByRole("menuitem", { name: "activity.manageAssociations" }));
        expect(input.onManageAssociations).toHaveBeenCalledWith({ workspace: "/repo/one" });

        await user.click(within(one).getByRole("button", { name: "workspaceRemoval.moreActions" }));
        await user.click(screen.getByRole("menuitem", { name: "shell.configureTarget" }));
        expect(input.onConfigureWorkspace).toHaveBeenCalledWith("/repo/one");

        await user.click(screen.getByRole("button", { name: "conversationNav.expandGroup two" }));
        const two = screen.getByRole("region", { name: "two" });
        await user.click(within(two).getByRole("button", { name: "session.newChat" }));
        expect(input.onNewSession).toHaveBeenCalledWith("/repo/two");
        await user.click(within(two).getByRole("button", { name: "workspaceRemoval.moreActions" }));
        await user.click(screen.getByRole("menuitem", { name: "activity.manageAssociations" }));
        expect(input.onManageAssociations).toHaveBeenCalledWith({ workspace: "/repo/two" });
    });

    it("keeps collapsed row actions mounted and renders search first only when expanded", () => {
        const input = props({ expandedWorkspaces: ["/repo/one"] });
        render(<Sidebar {...input} />);
        const two = screen.getByRole("region", { name: "two" });
        expect(within(two).getByRole("button", { name: "session.newChat" })).toBeTruthy();
        expect(
            within(two).getByRole("button", { name: "workspaceRemoval.moreActions" }),
        ).toBeTruthy();
        expect(within(two).queryByRole("button", { name: "pane.searchLabel" })).toBeNull();

        const one = screen.getByRole("region", { name: "one" });
        const actions = within(one)
            .getByRole("button", { name: "workspaceRemoval.moreActions" })
            .closest(".conversation-group-actions");
        expect(actions).not.toBeNull();
        const labels = Array.from(actions?.querySelectorAll("button") ?? []).map((btn) =>
            btn.getAttribute("aria-label"),
        );
        expect(labels).toEqual([
            "pane.searchLabel",
            "session.newChat",
            "workspaceRemoval.moreActions",
        ]);
    });

    it("collapses all expanded workspaces from the header button", async () => {
        const onExpandedWorkspacesChange = vi.fn();
        const input = props({
            expandedWorkspaces: ["/repo/one", "/repo/two"],
            onExpandedWorkspacesChange,
        });
        const { rerender } = render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        const collapseAll = screen.getByRole("button", { name: "conversationNav.collapseAll" });
        expect(collapseAll.hasAttribute("disabled")).toBe(false);

        await user.click(collapseAll);
        expect(onExpandedWorkspacesChange).toHaveBeenCalledWith([]);
        expect(
            screen.getByRole("button", { name: "conversationNav.expandGroup one" }),
        ).toBeTruthy();
        expect(
            screen.getByRole("button", { name: "conversationNav.expandGroup two" }),
        ).toBeTruthy();

        expect(
            screen
                .getByRole("button", { name: "conversationNav.collapseAll" })
                .hasAttribute("disabled"),
        ).toBe(true);
        rerender(<Sidebar {...input} mode="im" expandedWorkspaces={[]} />);
        expect(screen.queryByRole("button", { name: "conversationNav.collapseAll" })).toBeNull();
    });

    it("reveals the search box at the top of the expanded workspace group", async () => {
        const oneSearch = searchResult();
        const input = props({
            searches: searchesFor({ "/repo/one": oneSearch }),
        });
        render(<Sidebar {...input} />);
        const one = screen.getByRole("region", { name: "one" });
        expect(within(one).queryByRole("textbox", { name: "pane.searchLabel" })).toBeNull();
        const user = userEvent.setup({ delay: null });
        const toggle = within(one).getByRole("button", { name: "pane.searchLabel" });
        await user.click(toggle);
        const box = within(one).getByRole("textbox", { name: "pane.searchLabel" });
        expect(box).toBeTruthy();
        await user.type(box, "abc");
        expect(oneSearch.setQuery).toHaveBeenCalled();
        await user.click(toggle);
        expect(oneSearch.setQuery).toHaveBeenCalledWith("");
    });

    it("keeps focus in a remaining search when another group's search closes", async () => {
        const input = props();
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });

        await user.click(screen.getByRole("button", { name: "conversationNav.expandGroup two" }));
        const one = screen.getByRole("region", { name: "one" });
        const two = screen.getByRole("region", { name: "two" });
        await user.click(within(one).getByRole("button", { name: "pane.searchLabel" }));
        await user.click(within(two).getByRole("button", { name: "pane.searchLabel" }));
        const twoBox = within(two).getByRole("textbox", { name: "pane.searchLabel" });
        expect(document.activeElement).toBe(twoBox);

        await user.click(within(one).getByRole("button", { name: "pane.searchLabel" }));

        expect(within(one).queryByRole("textbox", { name: "pane.searchLabel" })).toBeNull();
        expect(document.activeElement).toBe(twoBox);
    });

    it("hides and clears group search when collapsing its group or collapsing all", async () => {
        const oneSearch = searchResult({ query: "abc" });
        const input = props({
            expandedWorkspaces: ["/repo/one", "/repo/two"],
            searches: searchesFor({ "/repo/one": oneSearch }),
        });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        const one = screen.getByRole("region", { name: "one" });
        await user.click(within(one).getByRole("button", { name: "pane.searchLabel" }));
        expect(within(one).getByRole("textbox", { name: "pane.searchLabel" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "conversationNav.collapseGroup one" }));
        expect(oneSearch.setQuery).toHaveBeenCalledWith("");
        await user.click(screen.getByRole("button", { name: "conversationNav.expandGroup one" }));
        expect(within(one).queryByRole("textbox", { name: "pane.searchLabel" })).toBeNull();

        await user.click(within(one).getByRole("button", { name: "pane.searchLabel" }));
        expect(within(one).getByRole("textbox", { name: "pane.searchLabel" })).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "conversationNav.collapseAll" }));
        expect(oneSearch.setQuery).toHaveBeenCalledWith("");
        await user.click(screen.getByRole("button", { name: "conversationNav.expandGroup one" }));
        expect(within(one).queryByRole("textbox", { name: "pane.searchLabel" })).toBeNull();
    });

    it("shows all workspaces and opens a session with its own workspace identity", async () => {
        const input = props();
        render(<Sidebar {...input} />);
        expect(screen.getByText("one")).toBeTruthy();
        expect(screen.getByText("two")).toBeTruthy();
        const user = userEvent.setup({ delay: null });
        await user.click(screen.getByRole("button", { name: "conversationNav.expandGroup two" }));
        await user.click(screen.getByRole("button", { name: /Second chat/ }));
        expect(input.onOpenSession).toHaveBeenCalledWith({
            workspace: "/repo/two",
            sessionId: "same-id",
        });
        expect(
            screen.getByText("Second chat").closest(".session-item")?.classList.contains("active"),
        ).toBe(false);
    });

    it("flattens channel conversations and opens a chat without expanding directories", async () => {
        const base = props();
        const input = props({
            mode: "im",
            conversations: [
                ...(base.conversations ?? []),
                {
                    channelId: "wecom",
                    peerId: "alice",
                    chatId: "chat-3",
                    sessionId: "im-3",
                    chatType: "group",
                    lastUsedAt: 3,
                },
            ],
        });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        expect(input.onOpenSession).not.toHaveBeenCalled();
        expect(input.onSelectWorkspace).not.toHaveBeenCalled();
        expect(screen.queryByRole("region")).toBeNull();
        expect(screen.queryByText("alice")).toBeNull();
        expect(screen.getByRole("button", { name: "chat-1" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "chat-3" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "chat-2" }));
        expect(input.onOpenSession).toHaveBeenCalledWith({
            workspace: makeImCwd("feishu", "bob", "chat-2"),
            sessionId: "im-2",
        });
    });

    it("puts rename, delete and conversation-scoped associations in the chat menu", async () => {
        const cwd = makeImCwd("wecom", "alice", "chat-1");
        const input = props({
            mode: "im",
            conversations: [
                {
                    channelId: "wecom",
                    peerId: "alice",
                    chatId: "chat-1",
                    sessionId: "im-1",
                    chatType: "group",
                    lastUsedAt: 1,
                    name: "Renamed chat",
                },
            ],
        });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        const row = screen.getByRole("button", { name: "Renamed chat" }).closest(".session-item");
        expect(row).not.toBeNull();

        await user.click(
            within(row as HTMLElement).getByRole("button", { name: "session.moreActions" }),
        );
        await user.click(screen.getByRole("menuitem", { name: /session.rename/ }));
        expect(input.onRename).toHaveBeenCalledWith({
            cwd,
            sessionId: "im-1",
            currentName: "Renamed chat",
        });

        await user.click(
            within(row as HTMLElement).getByRole("button", { name: "session.moreActions" }),
        );
        await user.click(screen.getByRole("menuitem", { name: /activity.manageAssociations/ }));
        expect(input.onManageAssociations).toHaveBeenCalledWith({ workspace: cwd });

        await user.click(
            within(row as HTMLElement).getByRole("button", { name: "session.moreActions" }),
        );
        await user.click(screen.getByRole("menuitem", { name: /workspaceRemoval.deleteIm/ }));
        expect(input.onRemoveWorkspace).toHaveBeenCalledWith({ cwd, cleanup: true });
        expect(input.onDelete).not.toHaveBeenCalled();
    });

    it("filters the flat chat list by channel and can restore all channels", async () => {
        const input = props({ mode: "im" });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        await user.click(screen.getByRole("button", { name: "conversationNav.filterByChannel" }));
        await user.click(screen.getByRole("menuitemradio", { name: "wecom" }));
        expect(screen.getByRole("button", { name: "chat-1" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "chat-2" })).toBeNull();

        await user.click(screen.getByRole("button", { name: "conversationNav.filterByChannel" }));
        await user.click(
            screen.getByRole("menuitemradio", { name: "conversationNav.allChannels" }),
        );
        expect(screen.getByRole("button", { name: "chat-2" })).toBeTruthy();
    });

    it("shows channel chats like workspace sessions: title, time and running dot", () => {
        const imCwd = makeImCwd("wecom", "alice", "chat-1");
        const base = props();
        const chatWorkspace = createEmptyWorkspace(imCwd);
        chatWorkspace.sessionStatesById["im-1"] = { ...createSessionState(), pending: true };
        const input = props({
            mode: "im",
            activeCwd: imCwd,
            workspaces: { ...base.workspaces, [imCwd]: chatWorkspace },
        });
        render(<Sidebar {...input} />);
        const chat = screen.getByRole("button", { name: "chat-1" });
        expect(chat.querySelector(".session-status-dot.running")).toBeTruthy();
        expect(chat.querySelector(".session-id")?.textContent).toBe("chat-1");
        expect(chat.querySelector(".session-time")?.textContent).not.toBe("");
        // The channel tag shares the time row, leaving the title and the
        // right-side actions menu with independent visual slots.
        const tag = chat.querySelector(".session-tag");
        expect(tag?.textContent).toBe("wecom · conversationNav.groupBadge");
        expect(tag?.parentElement?.classList.contains("session-secondary")).toBe(true);
    });

    it("offers channel setup when no IM conversations have arrived", async () => {
        const input = props({ mode: "im", conversations: [] });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        expect(screen.getByText("workspaceMode.imNone")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "conversationNav.manageChannels" }));
        expect(input.onManageChannels).toHaveBeenCalledOnce();
    });

    it("says the channel is not connected when the bound channel is down", () => {
        const input = props({ mode: "im", conversations: [], channelsConnected: false });
        render(<Sidebar {...input} />);

        expect(screen.getByText("workspaceMode.imNotConnected")).toBeTruthy();
        expect(screen.queryByText("workspaceMode.imNone")).toBeNull();
    });

    it("shows loadFailed with retry when the active workspace failed during cold start", async () => {
        const user = userEvent.setup({ delay: null });
        const onLoadWorkspace = vi.fn(async () => {});
        const input = props({
            activeCwd: "/repo/a",
            workspaces: {
                "/repo/a": {
                    ...createEmptyWorkspace("/repo/a", true),
                    listLoadError: "RPC timeout after 15000ms: session.list",
                },
            },
            onLoadWorkspace,
        });
        render(<Sidebar {...input} />);

        const failedLabel = screen.getByText("conversationNav.loadFailed");
        expect(failedLabel.getAttribute("title")).toBe("RPC timeout after 15000ms: session.list");
        await user.click(screen.getByRole("button", { name: "conversationNav.retry" }));
        expect(onLoadWorkspace).toHaveBeenCalledWith("/repo/a");
    });

    it("keeps search matches scoped to the active workspace", async () => {
        const oneSearch = searchResult({
            query: "match",
            sessions: [{ id: "search-id", name: "Matched chat", createdAt: "2026-01-01" }],
        });
        const input = props({ searches: searchesFor({ "/repo/one": oneSearch }) });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        await user.click(screen.getByRole("button", { name: "conversationNav.expandGroup two" }));
        const groups = screen.getAllByRole("region");
        expect(within(groups[0]).getByText("Matched chat")).toBeTruthy();
        expect(within(groups[1]).queryByText("Matched chat")).toBeNull();
    });

    it("shows an empty state when an expanded workspace has no sessions", () => {
        const input = props();
        const empty = createEmptyWorkspace("/repo/empty", true);
        empty.listTotal = 0;
        input.workspaces["/repo/empty"] = empty;
        input.activeCwd = empty.cwd;
        render(<Sidebar {...input} />);
        expect(
            within(screen.getByRole("region", { name: "empty" })).getByText(
                "conversationNav.noConversations",
            ),
        ).toBeTruthy();
    });

    it("keeps load more reachable when the last loaded session was deleted", () => {
        const input = props();
        const workspace = input.workspaces["/repo/one"];
        // The deleted row was the page's oldest entry, so the cursor still
        // names it while the list on screen is now empty.
        workspace.sessions = [];
        workspace.listCursor = { updatedAt: "2026-01-01", id: "same-id" };
        workspace.listTotal = 4;
        render(<Sidebar {...input} />);
        const group = screen.getByRole("region", { name: "one" });
        expect(within(group).queryByText("conversationNav.noConversations")).toBeNull();
        expect(within(group).getByRole("button", { name: /session.loadMore/ })).toBeTruthy();
    });

    it("shows loading rather than an empty state while the workspace list is unfetched", () => {
        const input = props();
        // Cold start renders the active group before initFromStorage's first
        // LOAD_SESSIONS lands; listTotal stays undefined until then.
        const pending = createEmptyWorkspace("/repo/pending", true);
        input.workspaces["/repo/pending"] = pending;
        input.activeCwd = pending.cwd;
        render(<Sidebar {...input} />);
        const group = screen.getByRole("region", { name: "pending" });
        expect(within(group).getByText("conversationNav.loading")).toBeTruthy();
        expect(within(group).queryByText("conversationNav.noConversations")).toBeNull();
    });

    it("keeps a failed project page visible and retries only that project", async () => {
        const input = props();
        const workspace = input.workspaces["/repo/one"];
        workspace.listCursor = { updatedAt: "2026-01-01", id: "same-id" };
        workspace.listTotal = 2;
        input.onLoadMore = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });

        await user.click(screen.getByRole("button", { name: /session.loadMore/ }));

        expect(await screen.findByText("conversationNav.loadFailed")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "conversationNav.retry" }));
        await waitFor(() => expect(input.onLoadMore).toHaveBeenCalledTimes(2));
        expect(screen.queryByText("conversationNav.loadFailed")).toBeNull();
    });

    it("keeps workspace groups independently expanded after a lazy load finishes", async () => {
        const input = props();
        const { rerender } = render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });

        await user.click(screen.getByRole("button", { name: "conversationNav.expandGroup two" }));
        await waitFor(() => expect(input.onLoadWorkspace).toHaveBeenCalledWith("/repo/two"));

        rerender(<Sidebar {...input} workspaces={{ ...input.workspaces }} />);

        expect(
            screen
                .getByRole("button", { name: "conversationNav.collapseGroup one" })
                .getAttribute("aria-expanded"),
        ).toBe("true");
        expect(
            screen
                .getByRole("button", { name: "conversationNav.collapseGroup two" })
                .getAttribute("aria-expanded"),
        ).toBe("true");

        await user.click(screen.getByRole("button", { name: "conversationNav.collapseGroup two" }));
        rerender(<Sidebar {...input} workspaces={{ ...input.workspaces }} />);

        expect(
            screen.getByRole("button", { name: "conversationNav.collapseGroup one" }),
        ).toBeTruthy();
        expect(
            screen.getByRole("button", { name: "conversationNav.expandGroup two" }),
        ).toBeTruthy();
    });

    it("restores and persists the explicit project expansion preference", async () => {
        const onExpandedWorkspacesChange = vi.fn();
        const input = props({
            expandedWorkspaces: ["/repo/two"],
            onExpandedWorkspacesChange,
        });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });

        expect(
            screen.getByRole("button", { name: "conversationNav.expandGroup one" }),
        ).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "conversationNav.collapseGroup two" }));
        expect(onExpandedWorkspacesChange).toHaveBeenCalledWith([]);
    });

    it("loads an unloaded restored group when workspaces arrive after the preference", async () => {
        const input = props({ expandedWorkspaces: ["/repo/one", "/repo/two"] });
        input.workspaces["/repo/one"].listTotal = 1;
        input.workspaces["/repo/two"] = createEmptyWorkspace("/repo/two");
        let finish!: () => void;
        input.onLoadWorkspace = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        const { rerender } = render(<Sidebar {...input} workspaces={{}} />);

        rerender(<Sidebar {...input} />);

        await waitFor(() => expect(input.onLoadWorkspace).toHaveBeenCalledWith("/repo/two"));
        const group = screen.getByRole("region", { name: "two" });
        expect(within(group).getByText("conversationNav.loading")).toBeTruthy();
        expect(input.onOpenSession).not.toHaveBeenCalled();
        rerender(<Sidebar {...input} workspaces={{ ...input.workspaces }} />);
        expect(input.onLoadWorkspace).toHaveBeenCalledTimes(1);

        finish();
        input.workspaces["/repo/two"] = {
            ...input.workspaces["/repo/two"],
            sessions: [{ id: "restored", name: "Restored chat", createdAt: "2026-01-01" }],
            listTotal: 1,
        };
        rerender(<Sidebar {...input} />);
        expect(await within(group).findByRole("button", { name: "Restored chat" })).toBeTruthy();
        expect(input.onLoadWorkspace).toHaveBeenCalledTimes(1);
    });

    it("retries a failed restored group only when the user requests it", async () => {
        const input = props({ expandedWorkspaces: ["/repo/two"] });
        input.workspaces["/repo/two"] = createEmptyWorkspace("/repo/two");
        const load = vi
            .fn()
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValue(undefined);
        input.onLoadWorkspace = load;
        const { rerender } = render(<Sidebar {...input} />);

        expect(await screen.findByText("conversationNav.loadFailed")).toBeTruthy();
        rerender(<Sidebar {...input} workspaces={{ ...input.workspaces }} />);
        expect(load).toHaveBeenCalledTimes(1);
        await userEvent
            .setup({ delay: null })
            .click(screen.getByRole("button", { name: "conversationNav.retry" }));
        await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByText("conversationNav.loadFailed")).toBeNull());
        rerender(<Sidebar {...input} workspaces={{ ...input.workspaces }} />);
        expect(load).toHaveBeenCalledTimes(2);
    });

    it("freezes workspace order after lazy loads and later session activity", () => {
        const input = props();
        const { rerender } = render(<Sidebar {...input} />);
        expect(
            screen.getAllByRole("region").map((region) => region.getAttribute("aria-label")),
        ).toEqual(["one", "two"]);

        const loadedTwo = {
            ...input.workspaces["/repo/two"],
            listTotal: 1,
            sessions: [
                {
                    id: "same-id",
                    name: "Second chat",
                    createdAt: "2026-01-01",
                    updatedAt: "2030-01-01",
                },
            ],
        };
        rerender(
            <Sidebar {...input} workspaces={{ ...input.workspaces, "/repo/two": loadedTwo }} />,
        );
        expect(
            screen.getAllByRole("region").map((region) => region.getAttribute("aria-label")),
        ).toEqual(["one", "two"]);

        const activeTwo = {
            ...loadedTwo,
            sessions: [{ ...loadedTwo.sessions[0], updatedAt: "2031-01-01" }],
        };
        rerender(
            <Sidebar {...input} workspaces={{ ...input.workspaces, "/repo/two": activeTwo }} />,
        );
        expect(
            screen.getAllByRole("region").map((region) => region.getAttribute("aria-label")),
        ).toEqual(["one", "two"]);
    });

    it("does not reorder channel chats when the selected conversation changes", () => {
        const input = props({ mode: "im", activeCwd: makeImCwd("feishu", "bob", "chat-2") });
        const { rerender } = render(<Sidebar {...input} />);
        const labels = () =>
            Array.from(document.querySelectorAll(".session-id")).map((node) => node.textContent);
        expect(labels()).toEqual(["chat-2", "chat-1"]);

        rerender(<Sidebar {...input} activeCwd={makeImCwd("wecom", "alice", "chat-1")} />);
        expect(labels()).toEqual(["chat-2", "chat-1"]);
    });
    it("keeps cached channel chats visible when a refresh fails and offers retry", () => {
        render(<Sidebar {...props({ mode: "im", conversationsError: "offline" })} />);
        expect(screen.getByRole("button", { name: "chat-1" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "conversationNav.retry" })).toBeTruthy();
    });

    it("shows loading rather than an empty state before the first channel result", () => {
        render(
            <Sidebar
                {...props({ mode: "im", conversations: null, conversationsLoading: false })}
            />,
        );
        expect(screen.getByText("conversationNav.loading")).toBeTruthy();
        expect(screen.queryByText("conversationNav.noConversations")).toBeNull();
    });
});

describe("conversation row activity", () => {
    it.each(["workspace", "im"] as const)(
        "shows running, waiting and unread in %s rows",
        (mode) => {
            const input = props({ mode });
            const cwd = mode === "workspace" ? "/repo/one" : makeImCwd("wecom", "alice", "chat-1");
            const sid = mode === "workspace" ? "same-id" : "im-1";
            const ws = input.workspaces[cwd] ?? createEmptyWorkspace(cwd);
            ws.sessionStatesById = {
                [sid]: {
                    ...createSessionState(),
                    execution: "running",
                    askUserPending: { ask: true },
                },
            };
            input.workspaces[cwd] = ws;
            input.unread = { [conversationActivityKey({ workspace: cwd, sessionId: sid })]: true };
            render(<Sidebar {...input} />);
            const row = screen.getByRole("button", {
                name: mode === "workspace" ? "First chat" : "chat-1",
            });
            expect(within(row).getByRole("img", { name: "session.status.waiting" })).toBeTruthy();
            expect(within(row).getByRole("img", { name: "session.status.unread" })).toBeTruthy();
            expect(row.querySelector(".session-status-dot.running")).toBeNull();
        },
    );

    it("exposes a localized running label when no input is pending", () => {
        const input = props();
        input.workspaces["/repo/one"].sessionStatesById = {
            "same-id": { ...createSessionState(), execution: "running" },
        };
        render(<Sidebar {...input} />);
        expect(
            within(screen.getByRole("button", { name: "First chat" })).getByRole("img", {
                name: "session.status.running",
            }),
        ).toBeTruthy();
    });

    it("shows error and pending-sync on rows and in the project summary", () => {
        const input = props();
        const cwd = "/repo/one";
        input.workspaces[cwd].sessions.push(
            { id: "incomplete", name: "Incomplete chat", createdAt: "2026-01-02" },
            { id: "failed", name: "Failed chat", createdAt: "2026-01-03" },
        );
        input.workspaces[cwd].sessionStatesById = {
            "same-id": createSessionState(),
            incomplete: { ...createSessionState(), sync: "incomplete" },
            failed: {
                ...createSessionState(),
                messages: [
                    {
                        id: "error",
                        kind: "system",
                        text: "[session.error] failed",
                        ts: 1,
                    },
                ],
            },
        };
        render(<Sidebar {...input} />);
        const group = screen.getByRole("region", { name: "one" });
        expect(
            within(screen.getByRole("button", { name: "Incomplete chat" })).getByRole("img", {
                name: "session.status.incomplete",
            }),
        ).toBeTruthy();
        expect(
            within(screen.getByRole("button", { name: "Failed chat" })).getByRole("img", {
                name: "session.status.error",
            }),
        ).toBeTruthy();
        const summary = group.querySelector(".conversation-group-status");
        expect(summary).toBeTruthy();
        expect(
            within(summary as HTMLElement).getByRole("img", {
                name: "session.status.incomplete",
            }),
        ).toBeTruthy();
        expect(
            within(summary as HTMLElement).getByRole("img", {
                name: "session.status.error",
            }),
        ).toBeTruthy();
    });
});

describe("workspace removal menus", () => {
    it.each([false, true])(
        "offers removal and cleanup on the expanded workspace row (cleanup: %s)",
        async (clean) => {
            const input = props();
            render(<Sidebar {...input} />);
            const user = userEvent.setup({ delay: null });
            const group = screen.getByRole("region", { name: "one" });
            const menu = within(group).getByRole("button", {
                name: "workspaceRemoval.moreActions",
            });
            menu.focus();
            await user.keyboard("{Enter}");
            await user.click(
                screen.getByRole("menuitem", {
                    name: clean ? "workspaceRemoval.removeAndClean" : "workspaceRemoval.remove",
                }),
            );
            expect(input.onRemoveWorkspace).toHaveBeenCalledWith({
                cwd: "/repo/one",
                cleanup: clean,
            });
            expect(input.onOpenSession).not.toHaveBeenCalled();
            expect(input.onLoadWorkspace).not.toHaveBeenCalled();
        },
    );

    it("removes a collapsed workspace through its row menu without expanding it", async () => {
        const input = props({ expandedWorkspaces: [] });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        const group = screen.getByRole("region", { name: "two" });
        await user.click(
            within(group).getByRole("button", { name: "workspaceRemoval.moreActions" }),
        );
        await user.click(screen.getByRole("menuitem", { name: "workspaceRemoval.remove" }));
        expect(input.onRemoveWorkspace).toHaveBeenCalledWith({
            cwd: "/repo/two",
            cleanup: false,
        });
        expect(
            screen.getByRole("button", { name: "conversationNav.expandGroup two" }),
        ).toBeTruthy();
    });

    it("temporarily removes an IM conversation without deleting or navigating", async () => {
        const input = props({ mode: "im" });
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        const row = screen.getByRole("button", { name: "chat-1" }).closest("li");
        await user.click(
            within(row as HTMLElement).getByRole("button", { name: "session.moreActions" }),
        );
        await user.click(screen.getByRole("menuitem", { name: /workspaceRemoval.hideIm/ }));
        expect(input.onRemoveWorkspace).toHaveBeenCalledWith({
            cwd: makeImCwd("wecom", "alice", "chat-1"),
            cleanup: false,
        });
        expect(input.onDelete).not.toHaveBeenCalled();
        expect(input.onOpenSession).not.toHaveBeenCalled();
    });

    it("preserves local chat deletion", async () => {
        const input = props();
        render(<Sidebar {...input} />);
        const user = userEvent.setup({ delay: null });
        const row = screen.getByRole("button", { name: "First chat" }).closest("li");
        await user.click(
            within(row as HTMLElement).getByRole("button", { name: "session.moreActions" }),
        );
        await user.click(screen.getByRole("menuitem", { name: /session.deleteSession/ }));
        expect(input.onDelete).toHaveBeenCalledWith({ cwd: "/repo/one", sessionId: "same-id" });
        expect(input.onRemoveWorkspace).not.toHaveBeenCalled();
    });
});
