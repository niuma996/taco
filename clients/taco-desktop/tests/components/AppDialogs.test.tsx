import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    AppDialogs,
    type AppDialogsHandle,
    type AppDialogsProps,
} from "../../src/components/AppDialogs";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

vi.mock("../../src/components/WorktreesDialog", () => ({
    WorktreesDialog: ({ open }: { open: boolean }) =>
        open ? <div data-testid="worktrees-dialog" /> : null,
}));
vi.mock("../../src/components/bots/BotCreateDialog", () => ({
    BotCreateDialog: ({ open }: { open: boolean }) =>
        open ? <div data-testid="bot-create-dialog" /> : null,
}));
vi.mock("../../src/components/bots/BotGroupDialog", () => ({
    BotGroupDialog: ({
        open,
        editingGroup,
    }: {
        open: boolean;
        editingGroup: { id: string } | null;
    }) => (open ? <div data-testid="bot-group-dialog">{editingGroup?.id ?? "new"}</div> : null),
}));
vi.mock("../../src/components/bots/BotProfileModal", () => ({
    BotProfileModal: ({ botId }: { botId: string | null }) =>
        botId ? <div data-testid="bot-profile-modal">{botId}</div> : null,
}));
vi.mock("../../src/components/WorkspaceAssociationsDialog", () => ({
    WorkspaceAssociationsDialog: ({ open, workspace }: { open: boolean; workspace: string }) =>
        open ? <div data-testid="associations-dialog">{workspace}</div> : null,
}));
vi.mock("../../src/components/WorkspaceRemovalDialog", () => ({
    WorkspaceRemovalDialog: ({ cwd, cleanup: shouldClean }: { cwd: string; cleanup: boolean }) => (
        <div data-testid="removal-dialog">{`${cwd}:${String(shouldClean)}`}</div>
    ),
}));
vi.mock("../../src/components/UpdateDialog", () => ({
    UpdateDialog: () => null,
}));
vi.mock("../../src/components/onboarding/OnboardingModal.js", () => ({
    OnboardingModal: () => null,
}));

afterEach(cleanup);

function makeProps(): AppDialogsProps {
    return {
        client: {} as AppDialogsProps["client"],
        wsApi: {
            deleteSession: vi.fn(),
            renameSession: vi.fn(),
            forgetWorkspace: vi.fn(),
        } as unknown as AppDialogsProps["wsApi"],
        botCluster: {
            templates: [],
            bots: [],
            createBot: vi.fn(),
            createGroup: vi.fn(),
            updateGroup: vi.fn(),
            setActiveGroupId: vi.fn(),
            getBotDetail: vi.fn(),
            updateBot: vi.fn(),
            deleteBot: vi.fn(),
            saveTemplateFromBot: vi.fn(),
        } as unknown as AppDialogsProps["botCluster"],
        configModal: {
            openModal: vi.fn(),
        } as unknown as AppDialogsProps["configModal"],
        lifecycle: {
            desktopConfig: { onboarding: { completed: true } },
            setDesktopConfig: vi.fn(),
            updateDialog: { open: false, version: null },
            closeUpdateDialog: vi.fn(),
        } as unknown as AppDialogsProps["lifecycle"],
        rightPanel: { close: vi.fn() } as unknown as AppDialogsProps["rightPanel"],
        sessionSearches: {
            forWorkspace: () => ({ setQuery: vi.fn(), refresh: vi.fn() }),
        } as unknown as AppDialogsProps["sessionSearches"],
        draftStore: { release: vi.fn() } as unknown as AppDialogsProps["draftStore"],
        conversationsPane: {
            hideConversation: vi.fn(),
            refreshConversations: vi.fn(),
        } as unknown as AppDialogsProps["conversationsPane"],
        conversationActivity: { release: vi.fn() },
        chatInput: {
            confirmNewSession: false,
            setConfirmNewSession: vi.fn(),
            pendingNewSessionCwd: null,
            setPendingNewSessionCwd: vi.fn(),
            pendingDeleteSession: null,
            setPendingDeleteSession: vi.fn(),
            pendingRenameSession: null,
            setPendingRenameSession: vi.fn(),
        } as unknown as AppDialogsProps["chatInput"],
        t: ((key: string) => key) as unknown as AppDialogsProps["t"],
        pushNotification: vi.fn(),
        activeCwd: "/repo",
        owningWorkspaceCwd: "/repo",
        workspaces: {},
        modelOptions: [],
        defaultCwdSettled: true,
        worktreeTriggerRef: { current: null },
        requestNewSession: vi.fn(),
        startNewSession: vi.fn(),
        pendingNewDraft: { current: null },
        openBotDm: vi.fn(),
        loadAvailableChannels: vi.fn().mockResolvedValue([]),
        setExpandedWorkspaces: vi.fn(),
        sessionOpenRequestGuardRef: { current: { begin: () => () => true, invalidate: vi.fn() } },
    };
}

describe("AppDialogs handle", () => {
    it("opens local dialogs without re-rendering the parent host", () => {
        const props = makeProps();
        let hostRenders = 0;
        let handle: AppDialogsHandle | null = null;

        function Host() {
            hostRenders += 1;
            return (
                <AppDialogs
                    ref={(value) => {
                        handle = value;
                    }}
                    {...props}
                />
            );
        }

        render(<Host />);
        expect(hostRenders).toBe(1);
        expect(handle).toBeTruthy();

        act(() => {
            handle?.openWorktrees();
            handle?.openBotCreate();
            handle?.openBotGroupCreate();
            handle?.openBotEdit("bot-1");
            handle?.openAssociations({ workspace: "/repo" });
            handle?.openWorkspaceRemoval({ cwd: "/repo", cleanup: true });
        });

        expect(screen.getByTestId("worktrees-dialog")).toBeTruthy();
        expect(screen.getByTestId("bot-create-dialog")).toBeTruthy();
        expect(screen.getByTestId("bot-group-dialog").textContent).toBe("new");
        expect(screen.getByTestId("bot-profile-modal").textContent).toBe("bot-1");
        expect(screen.getByTestId("associations-dialog").textContent).toBe("/repo");
        expect(screen.getByTestId("removal-dialog").textContent).toBe("/repo:true");
        expect(hostRenders).toBe(1);

        act(() => {
            handle?.openBotGroupEdit({ id: "grp-1" } as Parameters<
                AppDialogsHandle["openBotGroupEdit"]
            >[0]);
        });
        expect(screen.getByTestId("bot-group-dialog").textContent).toBe("grp-1");
        expect(hostRenders).toBe(1);
    });
});
