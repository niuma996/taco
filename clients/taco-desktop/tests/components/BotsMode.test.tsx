import {
    asSessionId,
    type BotGroupMessage,
    type BotGroupProfile,
    type BotProfile,
    makeBotCwd,
} from "@taco-ai/protocol";
import {
    act,
    cleanup,
    fireEvent,
    render,
    renderHook,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotConfigDrawer } from "../../src/components/bots/BotConfigDrawer";
import { BotDmSessionTabs } from "../../src/components/bots/BotDmSessionTabs";
import { BotSessionReadOnlyBar } from "../../src/components/bots/BotSessionReadOnlyBar";
import { ChannelBotRoutingRow } from "../../src/components/bots/ChannelBotRoutingRow";
import { GroupMessageBody } from "../../src/components/bots/GroupMessageBody";
import { ToastProvider } from "../../src/components/ToastProvider";
import { WorkspaceModeTabs } from "../../src/components/WorkspaceModeTabs";
import type { UseBotClusterResult } from "../../src/hooks/useBotCluster";
import { useBotDmNavigation } from "../../src/hooks/useBotDmNavigation";
import { BotGroupDraftStore } from "../../src/lib/botGroupDraftStore";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { splitStreamingMarkdownBlocks } from "../../src/lib/streamingMarkdownBlocks";
import { BotGroupPane } from "../../src/views/BotGroupPane";
import { BotsSidebar } from "../../src/views/BotsSidebar";
import { queryWrapper } from "../helpers/queryWrapper";

vi.mock("@tauri-apps/api/core", () => ({
    convertFileSrc: (path: string) => `asset://${path}`,
}));

vi.mock("@tauri-apps/api/webview", () => ({
    getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));

const SAMPLE_BOTS: BotProfile[] = [
    {
        id: "eng",
        name: "Engineer",
        handle: "eng",
        description: "Builds code",
        toolsPolicy: { fsTools: "allow", shell: "allow", subagents: "allow" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
    },
    {
        id: "rev",
        name: "Reviewer",
        handle: "rev",
        description: "Reviews specs",
        toolsPolicy: { fsTools: "read-only", shell: "deny", subagents: "allow" },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 2,
        updatedAt: 2,
    },
];

const SAMPLE_GROUP: BotGroupProfile = {
    id: "squad",
    name: "Core Squad",
    description: "Team room",
    memberBotIds: ["eng", "rev"],
    relayLimit: 4,
    createdAt: 1,
    updatedAt: 1,
};

describe("Bots desktop UI", () => {
    afterEach(() => {
        cleanup();
    });
    it("cycles through workspace -> im -> bot in WorkspaceModeTabs and skips disabled im", () => {
        const onModeChange = vi.fn();
        const { rerender } = render(
            <WorkspaceModeTabs mode="workspace" onModeChange={onModeChange} />,
        );
        const group = screen.getByRole("radiogroup");
        fireEvent.keyDown(group, { key: "ArrowRight" });
        expect(onModeChange).toHaveBeenLastCalledWith("im");

        rerender(
            <WorkspaceModeTabs
                mode="workspace"
                onModeChange={onModeChange}
                imDisabled
                imDisabledReason="No channel"
            />,
        );
        fireEvent.keyDown(group, { key: "ArrowRight" });
        expect(onModeChange).toHaveBeenLastCalledWith("bot");
    });

    it("renders bots and groups in BotsSidebar and filters by query", () => {
        const onSelectBot = vi.fn();
        const onSelectGroup = vi.fn();
        render(
            <BotsSidebar
                bots={SAMPLE_BOTS}
                groups={[SAMPLE_GROUP]}
                loading={false}
                error={null}
                activeCwd=""
                activeGroupId={null}
                memberStatusByGroup={{}}
                onSelectBot={onSelectBot}
                onSelectGroup={onSelectGroup}
                onNewBot={vi.fn()}
                onNewGroup={vi.fn()}
                onEditBot={vi.fn()}
                onEditGroup={vi.fn()}
                onRetry={vi.fn()}
            />,
        );

        expect(screen.getByText("Engineer")).toBeTruthy();
        expect(screen.getByText("Core Squad")).toBeTruthy();

        fireEvent.click(screen.getByText("Engineer"));
        expect(onSelectBot).toHaveBeenCalledWith(SAMPLE_BOTS[0]);

        fireEvent.click(screen.getByText("Core Squad"));
        expect(onSelectGroup).toHaveBeenCalledWith(SAMPLE_GROUP);
    });

    it("shows @mention autocomplete and live member statuses in BotGroupPane", () => {
        const onSend = vi.fn().mockResolvedValue(undefined);
        const messages: BotGroupMessage[] = [
            {
                msgId: "m1",
                groupId: "squad",
                sender: { kind: "bot", id: "eng", name: "Engineer", handle: "eng" },
                content: "Ready to review!",
                mentions: { all: false, botIds: [] },
                relayDepth: 1,
                createdAt: Date.now(),
            },
        ];

        render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{
                        rev: { state: "thinking", attention: "ambient", draftText: "" },
                    }}
                    onSend={onSend}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        expect(screen.getByText("Ready to review!")).toBeTruthy();
        expect(screen.getByRole("status").textContent).toContain("Reviewer");

        const textarea = screen.getByRole("combobox");
        fireEvent.change(textarea, { target: { value: "Hi @", selectionStart: 4 } });
        const listbox = screen.getByRole("listbox");
        expect(within(listbox).getByText("@all")).toBeTruthy();
        expect(within(listbox).getByText("@eng")).toBeTruthy();
    });

    it("supports quoting group messages and forwarding quotes on send", async () => {
        const onSend = vi.fn().mockResolvedValue(undefined);
        const messages: BotGroupMessage[] = [
            {
                msgId: "m1",
                groupId: "squad",
                sender: { kind: "bot", id: "eng", name: "Engineer", handle: "eng" },
                content: "Initial architecture proposal",
                attachments: [
                    {
                        name: "spec.pdf",
                        mimeType: "application/pdf",
                        size: 2048,
                        path: "/tmp/spec.pdf",
                        kind: "file",
                    },
                ],
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: Date.now(),
            },
        ];

        render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={onSend}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        expect(screen.getByText("spec.pdf")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "bots.quoteMessage" }));
        expect(screen.getByText("Engineer: Initial architecture proposal")).toBeTruthy();

        const textarea = screen.getByRole("combobox");
        fireEvent.change(textarea, { target: { value: "@eng LGTM", selectionStart: 9 } });
        fireEvent.keyDown(textarea, { key: "Enter" });

        await waitFor(() => {
            expect(onSend).toHaveBeenCalledWith("@eng LGTM", {
                quotes: [
                    {
                        role: "assistant",
                        messageId: "m1",
                        text: "Engineer: Initial architecture proposal",
                    },
                ],
            });
        });
    });

    it("renders BotConfigDrawer in bot mode with scheduled jobs and in group mode with members", async () => {
        const mockClient = {
            getServerCapabilities: () => ({ methods: ["botChannels.listBindings"] }),
            callProcess: vi.fn().mockResolvedValue({
                jobs: [
                    {
                        id: "job-1",
                        name: "Daily Standup",
                        schedule: { kind: "cron", expr: "0 9 * * *" },
                        command: "agent.invoke",
                        args: { workspace: "bot://eng", prompt: "Summarize" },
                        enabled: false,
                        run_on_startup: false,
                    },
                ],
            }),
            botChannelsListBindings: vi.fn().mockResolvedValue({ bindings: [] }),
            workspaceAssociationsGet: vi.fn().mockResolvedValue({ entries: [] }),
        } as unknown as TacoClient;

        // BotConfigDrawer renders BotAssociatedDirs, which reads workspace
        // associations through React Query; the drawer needs a provider.
        const { wrapper } = queryWrapper();
        const { rerender } = render(
            <BotConfigDrawer
                open
                client={mockClient}
                bot={SAMPLE_BOTS[0]}
                bots={SAMPLE_BOTS}
                onClose={vi.fn()}
                onEditBot={vi.fn()}
                onEditGroup={vi.fn()}
                onOpenBot={vi.fn()}
                onManageAssociations={vi.fn()}
                onOpenConfigView={vi.fn()}
            />,
            { wrapper },
        );

        expect(screen.getByText("Engineer")).toBeTruthy();
        await waitFor(() => {
            expect(screen.getByText("Daily Standup")).toBeTruthy();
        });

        rerender(
            <BotConfigDrawer
                open
                client={mockClient}
                group={SAMPLE_GROUP}
                bots={SAMPLE_BOTS}
                onClose={vi.fn()}
                onEditBot={vi.fn()}
                onEditGroup={vi.fn()}
                onOpenBot={vi.fn()}
                onManageAssociations={vi.fn()}
                onOpenConfigView={vi.fn()}
            />,
        );

        expect(screen.getByText("Core Squad")).toBeTruthy();
        expect(screen.getByText("Reviewer")).toBeTruthy();
    });

    it("opens an image preview modal when clicking an image attachment in BotGroupPane", () => {
        const messages: BotGroupMessage[] = [
            {
                msgId: "m-img",
                groupId: "squad",
                sender: { kind: "user", id: "user", name: "User" },
                content: "Check this screenshot",
                attachments: [
                    {
                        name: "diagram.png",
                        mimeType: "image/png",
                        size: 4096,
                        path: "/tmp/diagram.png",
                        kind: "image",
                    },
                ],
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: Date.now(),
            },
        ];

        render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        const previewBtn = screen.getByRole("button", { name: "bots.previewAttachment" });
        fireEvent.click(previewBtn);

        const dialog = screen.getByRole("dialog");
        const img = within(dialog).getByRole("img", { name: "diagram.png" });
        expect(img.getAttribute("src")).toBe("asset:///tmp/diagram.png");
    });

    it("renders localized user sender label, avatar, and quote attribution while preserving IM sender names", () => {
        const messages: BotGroupMessage[] = [
            {
                msgId: "m-local",
                groupId: "squad",
                sender: { kind: "user", id: "user", name: "User", origin: "desktop" },
                content: "Local hello",
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: Date.now(),
            },
            {
                msgId: "m-im",
                groupId: "squad",
                sender: {
                    kind: "user",
                    id: "im:feishu:ou_1",
                    name: "IM feishu · ou_1",
                    origin: "im-bridge",
                },
                content: "External hello",
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: Date.now(),
            },
        ];

        const { container } = render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        const localRow = container.querySelector('[data-msg-id="m-local"]') as HTMLElement;
        const imRow = container.querySelector('[data-msg-id="m-im"]') as HTMLElement;
        expect(localRow.querySelector(".bot-avatar--user")).toBeTruthy();
        expect(within(localRow).getByText("bots.groupUserSender")).toBeTruthy();
        expect(within(localRow).queryByText("User")).toBeNull();
        expect(imRow.querySelector(".bot-avatar--user")).toBeTruthy();
        expect(within(imRow).getByText("IM feishu · ou_1")).toBeTruthy();

        fireEvent.click(within(localRow).getByRole("button", { name: "bots.quoteMessage" }));
        expect(screen.getByText("bots.groupUserSender: Local hello")).toBeTruthy();
    });

    it("saves allowGroupChats and allowedPeerIds from ChannelBotRoutingRow", async () => {
        const setBinding = vi.fn().mockResolvedValue({ binding: { id: "bcb-1" } });
        const onChanged = vi.fn();
        const mockClient = {
            botChannelsSetBinding: setBinding,
            botChannelsDeleteBinding: vi.fn(),
        } as unknown as TacoClient;

        render(
            <ChannelBotRoutingRow
                channelId="wecom"
                client={mockClient}
                bots={SAMPLE_BOTS}
                groups={[SAMPLE_GROUP]}
                binding={{
                    id: "bcb-1",
                    channelId: "wecom",
                    target: { kind: "bot", botId: "eng" },
                    enabled: true,
                    allowGroupChats: false,
                    allowedPeerIds: ["alice"],
                    createdAt: 1,
                    updatedAt: 1,
                }}
                onChanged={onChanged}
            />,
        );

        const groupSwitch = screen.getByRole("switch");
        fireEvent.click(groupSwitch);
        await waitFor(() => {
            expect(setBinding).toHaveBeenCalledWith(
                expect.objectContaining({
                    channelId: "wecom",
                    allowGroupChats: true,
                }),
            );
        });

        const peerInput = screen.getByLabelText("channels.botRoutingAllowedPeersLabel");
        fireEvent.change(peerInput, { target: { value: "alice, bob" } });
        fireEvent.click(screen.getByRole("button", { name: "bots.save" }));
        await waitFor(() => {
            expect(setBinding).toHaveBeenCalledWith(
                expect.objectContaining({
                    channelId: "wecom",
                    allowedPeerIds: ["alice", "bob"],
                }),
            );
        });
        expect(onChanged).toHaveBeenCalledTimes(2);
    });

    it("activates the bot-routing picker and the group switch from their row titles", async () => {
        const setBinding = vi.fn().mockResolvedValue({ binding: { id: "bcb-1" } });
        const mockClient = {
            botChannelsSetBinding: setBinding,
            botChannelsDeleteBinding: vi.fn(),
        } as unknown as TacoClient;

        const renderRow = () =>
            render(
                <ChannelBotRoutingRow
                    channelId="wecom"
                    client={mockClient}
                    bots={SAMPLE_BOTS}
                    groups={[SAMPLE_GROUP]}
                    binding={{
                        id: "bcb-1",
                        channelId: "wecom",
                        target: { kind: "bot", botId: "eng" },
                        enabled: true,
                        allowGroupChats: false,
                        allowedPeerIds: ["alice"],
                        createdAt: 1,
                        updatedAt: 1,
                    }}
                    onChanged={vi.fn()}
                />,
            );

        // The routing title opens the picker it labels.
        renderRow();
        fireEvent.click(screen.getByText("channels.botRoutingLabel"));
        expect(await screen.findByRole("listbox")).toBeTruthy();
        cleanup();

        // The group-chats title toggles the switch it labels.
        renderRow();
        fireEvent.click(screen.getByText("channels.botRoutingAllowGroupsLabel"));
        await waitFor(() => {
            expect(setBinding).toHaveBeenCalledWith(
                expect.objectContaining({
                    channelId: "wecom",
                    allowGroupChats: true,
                }),
            );
        });
    });

    it("renders isolated streaming drafts from BotGroupDraftStore, clears on idle, and toggles auto-relay pause", async () => {
        const draftStore = new BotGroupDraftStore(10);
        const onToggleAutoRelayPaused = vi.fn().mockResolvedValue(undefined);
        let parentRenders = 0;

        function Harness() {
            parentRenders++;
            return (
                <ToastProvider>
                    <BotGroupPane
                        group={SAMPLE_GROUP}
                        bots={SAMPLE_BOTS}
                        messages={[]}
                        hasMore={false}
                        memberStatuses={{
                            eng: { state: "speaking", attention: "mentioned", draftText: "" },
                        }}
                        draftStore={draftStore}
                        onSend={vi.fn().mockResolvedValue(undefined)}
                        onAbort={vi.fn().mockResolvedValue(undefined)}
                        onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                        onEditGroup={vi.fn()}
                        onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                        onToggleAutoRelayPaused={onToggleAutoRelayPaused}
                    />
                </ToastProvider>
            );
        }

        render(<Harness />);
        const rendersBeforeDeltas = parentRenders;

        draftStore.appendDelta(SAMPLE_GROUP.id, "eng", "First paragraph\n\n");
        draftStore.appendDelta(SAMPLE_GROUP.id, "eng", "Streaming tail");

        await waitFor(() => {
            expect(screen.getByText("First paragraph")).toBeTruthy();
            expect(screen.getByText("Streaming tail")).toBeTruthy();
        });
        expect(parentRenders).toBe(rendersBeforeDeltas);

        draftStore.clearBot(SAMPLE_GROUP.id, "eng");
        await waitFor(() => {
            expect(screen.queryByText("Streaming tail")).toBeNull();
        });

        const pauseBtn = screen.getByRole("button", { name: "bots.pauseAutoRelay" });
        fireEvent.click(pauseBtn);
        await waitFor(() => {
            expect(onToggleAutoRelayPaused).toHaveBeenCalledWith(true);
        });
    });

    it("splits completed markdown blocks while keeping open code fences and loose lists intact", () => {
        const fenced = "Intro paragraph\n\n```ts\nconst a = 1;\n\nconst b = 2;";
        expect(splitStreamingMarkdownBlocks(fenced)).toEqual({
            completed: ["Intro paragraph"],
            tail: "```ts\nconst a = 1;\n\nconst b = 2;",
        });

        const looseList = "Header\n\n1. First item\n\n2. Second item";
        expect(splitStreamingMarkdownBlocks(looseList)).toEqual({
            completed: ["Header"],
            tail: "1. First item\n\n2. Second item",
        });
    });

    it("isolates composer keystrokes from message rows and resets draft on group switch", () => {
        const timeSpy = vi.spyOn(Date.prototype, "toLocaleTimeString");
        const messages: BotGroupMessage[] = [
            {
                msgId: "m1",
                groupId: "squad",
                sender: { kind: "bot", id: "eng", name: "Engineer", handle: "eng" },
                content: "Existing message",
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: Date.now(),
            },
        ];

        const { rerender } = render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        const initialRowRenders = timeSpy.mock.calls.length;
        expect(initialRowRenders).toBeGreaterThan(0);

        const textarea = screen.getByRole("combobox") as HTMLTextAreaElement;
        fireEvent.change(textarea, { target: { value: "Hello", selectionStart: 5 } });
        fireEvent.change(textarea, { target: { value: "Hello @e", selectionStart: 8 } });
        expect(screen.getByRole("listbox")).toBeTruthy();
        expect(timeSpy.mock.calls.length).toBe(initialRowRenders);

        fireEvent.click(screen.getByRole("button", { name: "bots.quoteMessage" }));
        expect(screen.getByText("Engineer: Existing message")).toBeTruthy();

        rerender(
            <ToastProvider>
                <BotGroupPane
                    group={{ ...SAMPLE_GROUP, id: "squad-2", name: "Second Squad" }}
                    bots={SAMPLE_BOTS}
                    messages={[]}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        expect((screen.getByRole("combobox") as HTMLTextAreaElement).value).toBe("");
        expect(screen.queryByText("Engineer: Existing message")).toBeNull();
        timeSpy.mockRestore();
    });

    it("does not restore a failed send draft into a newly selected group", async () => {
        let rejectSend!: (err: Error) => void;
        const onSend = vi.fn(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectSend = reject;
                }),
        );

        const { rerender } = render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={[]}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={onSend}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        const textarea = screen.getByRole("combobox") as HTMLTextAreaElement;
        fireEvent.change(textarea, { target: { value: "Group A draft", selectionStart: 13 } });
        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(onSend).toHaveBeenCalledTimes(1);

        rerender(
            <ToastProvider>
                <BotGroupPane
                    group={{ ...SAMPLE_GROUP, id: "squad-2", name: "Second Squad" }}
                    bots={SAMPLE_BOTS}
                    messages={[]}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        rejectSend(new Error("network down"));
        await waitFor(() => {
            expect(screen.getByText("bots.sendFailed")).toBeTruthy();
        });
        expect((screen.getByRole("combobox") as HTMLTextAreaElement).value).toBe("");
    });

    it("restores raw un-trimmed input when sending fails in the same group", async () => {
        const onSend = vi.fn().mockRejectedValue(new Error("boom"));
        render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={[]}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={onSend}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        const rawDraft = "  first line\nsecond line  ";
        const textarea = screen.getByRole("combobox") as HTMLTextAreaElement;
        fireEvent.change(textarea, {
            target: { value: rawDraft, selectionStart: rawDraft.length },
        });
        fireEvent.keyDown(textarea, { key: "Enter" });

        await waitFor(() => {
            expect(onSend).toHaveBeenCalledWith(rawDraft.trim(), {});
            expect(textarea.value).toBe(rawDraft);
        });
    });

    it("shows a scroll-to-bottom button when scrolled up and hides it after clicking", () => {
        const messages: BotGroupMessage[] = [
            {
                msgId: "m1",
                groupId: "squad",
                sender: { kind: "bot", id: "eng", name: "Engineer", handle: "eng" },
                content: "Older message",
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: Date.now(),
            },
        ];
        const { container } = render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                />
            </ToastProvider>,
        );

        const scroller = container.querySelector(".bot-group-pane__scroll") as HTMLElement;
        expect(scroller).toBeTruthy();
        expect(screen.queryByRole("button", { name: "chat.scrollToBottom" })).toBeNull();

        const scrollTo = vi.fn(({ top }: { top: number }) => {
            scroller.scrollTop = top;
        });
        Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 });
        Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
        scroller.scrollTop = 200;
        scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo;

        fireEvent.scroll(scroller);
        const btn = screen.getByRole("button", { name: "chat.scrollToBottom" });
        fireEvent.click(btn);
        expect(scrollTo).toHaveBeenCalledWith({ top: 1000 });
        expect(screen.queryByRole("button", { name: "chat.scrollToBottom" })).toBeNull();
    });

    it("resets BotsSidebar scrollTop on search change and reveals newly selected active bot", () => {
        const scrollIntoView = vi.fn();
        const original = HTMLElement.prototype.scrollIntoView;
        HTMLElement.prototype.scrollIntoView = scrollIntoView;
        try {
            const baseProps = {
                bots: SAMPLE_BOTS,
                groups: [SAMPLE_GROUP],
                loading: false,
                error: null,
                activeCwd: "",
                activeGroupId: null,
                memberStatusByGroup: {},
                onSelectBot: vi.fn(),
                onSelectGroup: vi.fn(),
                onNewBot: vi.fn(),
                onNewGroup: vi.fn(),
                onEditBot: vi.fn(),
                onEditGroup: vi.fn(),
                onRetry: vi.fn(),
            };
            const { container, rerender } = render(<BotsSidebar {...baseProps} />);
            const scrollEl = container.querySelector(".bots-sidebar__scroll") as HTMLElement;
            expect(scrollEl).toBeTruthy();
            expect(scrollIntoView).not.toHaveBeenCalled();

            rerender(<BotsSidebar {...baseProps} activeCwd="bot://rev" />);
            expect(scrollIntoView).toHaveBeenCalledTimes(1);
            expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });

            // Re-render for the same active bot must not scroll again.
            rerender(<BotsSidebar {...baseProps} activeCwd="bot://rev" bots={[...SAMPLE_BOTS]} />);
            expect(scrollIntoView).toHaveBeenCalledTimes(1);

            scrollEl.scrollTop = 200;
            const search = screen.getByPlaceholderText("bots.searchPlaceholder");
            fireEvent.change(search, { target: { value: "rev" } });
            expect(scrollEl.scrollTop).toBe(0);
            expect(scrollIntoView).toHaveBeenCalledTimes(2);

            // Clearing search re-reveals the active bot row.
            fireEvent.change(search, { target: { value: "" } });
            expect(scrollIntoView).toHaveBeenCalledTimes(3);
            expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
        } finally {
            HTMLElement.prototype.scrollIntoView = original;
        }
    });

    it("renders structured handoff strip in BotGroupPane and blocks disallowed direct taco-mention links", () => {
        const onOpenBot = vi.fn();
        const messages: BotGroupMessage[] = [
            {
                msgId: "h1",
                groupId: SAMPLE_GROUP.id,
                sender: { kind: "bot", id: "eng", name: "Engineer", handle: "eng" },
                content:
                    "Summary mentioning [Rev](taco-mention:bot/rev), [Eng](taco-mention:bot/eng), and [All](taco-mention:all).",
                mentions: { all: false, botIds: ["rev"] },
                handoffs: [{ botId: "rev", handle: "rev", name: "Reviewer", task: "Review patch" }],
                relayDepth: 1,
                createdAt: 100,
            },
        ];
        const { container } = render(
            <ToastProvider>
                <BotGroupPane
                    group={SAMPLE_GROUP}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                    onOpenBot={onOpenBot}
                />
            </ToastProvider>,
        );
        const handoffRow = container.querySelector(".bot-group-msg__handoff-row");
        expect(handoffRow?.textContent).toContain("@rev");
        expect(handoffRow?.textContent).toContain("Review patch");
        const bodyChips = Array.from(
            container.querySelectorAll(".bot-group-msg__body .bot-mention"),
        ).map((el) => el.textContent);
        expect(bodyChips).toEqual(["Rev"]);

        // Direct GroupMessageBody check with allowAllMention=false and empty allowedMentionBotIds.
        const bodyRender = render(
            <GroupMessageBody
                content="Check [Rev](taco-mention:bot/rev) and [All](taco-mention:all)"
                members={SAMPLE_BOTS}
                markdown
                allowedMentionBotIds={[]}
                allowAllMention={false}
            />,
        );
        expect(bodyRender.container.querySelectorAll(".bot-mention").length).toBe(0);
    });

    it("renders group tab, multi-session switcher, and back-to-group action in BotDmSessionTabs", () => {
        const onSelectTab = vi.fn();
        const onSelectSession = vi.fn();
        const onReturnToGroup = vi.fn();

        const { container } = render(
            <BotDmSessionTabs
                tabs={[{ key: "direct" }, { key: "group", count: 2 }, { key: "peer", count: 1 }]}
                activeTab="group"
                onSelectTab={onSelectTab}
                activeSessions={[
                    { id: "bg-1", tab: "group", label: "Squad A", groupId: "g1" },
                    {
                        id: "bg-2",
                        tab: "group",
                        label: "Squad B",
                        sublabel: "Release",
                        groupId: "g2",
                    },
                ]}
                activeSessionId="bg-1"
                onSelectSession={onSelectSession}
                backToGroup={{ id: "g1", name: "Squad A" }}
                onReturnToGroup={onReturnToGroup}
            />,
        );

        expect(container.querySelector(".bot-dm-tabs")).toBeTruthy();
        expect(screen.getByRole("tab", { name: "bots.tabGroupChats 2" })).toBeTruthy();
        const firstRadio = screen.getByRole("radio", { name: "Squad A" });
        const secondRadio = screen.getByRole("radio", { name: "Squad B Release" });
        expect(firstRadio.getAttribute("aria-checked")).toBe("true");
        fireEvent.keyDown(screen.getByRole("radiogroup"), { key: "ArrowRight" });
        expect(onSelectSession).toHaveBeenCalledWith("bg-2");
        fireEvent.click(secondRadio);
        expect(onSelectSession).toHaveBeenCalledTimes(2);

        fireEvent.click(screen.getByRole("button", { name: "bots.backToGroup" }));
        expect(onReturnToGroup).toHaveBeenCalledWith("g1");
    });

    it("renders BotSessionReadOnlyBar for group, scheduled, and peer notices without duplicate back button", () => {
        const onUnlockPeer = vi.fn();
        const { rerender, container } = render(
            <BotSessionReadOnlyBar
                botHandle="eng"
                notice={{ kind: "group", group: { id: "squad", name: "Core Squad" } }}
                peerUnlocked={false}
                onUnlockPeer={onUnlockPeer}
            />,
        );
        expect(screen.getByRole("status").textContent).toContain("bots.readOnlyGroupNotice");
        expect(screen.queryByRole("button")).toBeNull();

        rerender(
            <BotSessionReadOnlyBar
                botHandle="eng"
                notice={{ kind: "scheduled" }}
                peerUnlocked={false}
                onUnlockPeer={onUnlockPeer}
            />,
        );
        expect(screen.getByRole("status").textContent).toContain("bots.readOnlyScheduledNotice");

        rerender(
            <BotSessionReadOnlyBar
                botHandle="eng"
                notice={{ kind: "peer", sourceLabel: "@master" }}
                peerUnlocked={false}
                onUnlockPeer={onUnlockPeer}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "bots.unlockPeerComposer" }));
        expect(onUnlockPeer).toHaveBeenCalledTimes(1);

        rerender(
            <BotSessionReadOnlyBar
                botHandle="eng"
                notice={{ kind: "peer", sourceLabel: "@master" }}
                peerUnlocked={true}
                onUnlockPeer={onUnlockPeer}
            />,
        );
        expect(container.firstChild).toBeNull();
    });

    it("keeps activeBotDmTab on group while loadingSid is bg-* and activeSid is undefined", () => {
        const groupWithSession: BotGroupProfile = {
            ...SAMPLE_GROUP,
            memberSessionIds: { eng: asSessionId("bg-1") },
        };
        const botCluster = {
            bots: SAMPLE_BOTS,
            groups: [groupWithSession],
            settled: true,
            activeGroupId: null,
            setActiveGroupId: vi.fn(),
            botStatusById: {},
            peerDmUnreadByBotId: {},
            clearPeerDmUnread: vi.fn(),
        } as unknown as UseBotClusterResult;
        const client = {
            sessionList: vi.fn().mockResolvedValue({ sessions: [] }),
        } as unknown as TacoClient;

        const { result } = renderHook(
            () =>
                useBotDmNavigation({
                    client,
                    botCluster,
                    conversationMode: "bot",
                    activeCwd: makeBotCwd("eng"),
                    activeSid: undefined,
                    loadingSid: "bg-1",
                    uiLanguage: "en",
                    openBotWorkspace: vi.fn().mockResolvedValue(true),
                    beginSessionOpenRequest: () => () => true,
                    invalidateSessionOpenRequest: vi.fn(),
                }),
            { wrapper: queryWrapper().wrapper },
        );

        expect(result.current.activeBotDmTab).toBe("group");
        expect(result.current.activeDisplaySid).toBe("bg-1");
        expect(result.current.activeBotSessionNotice?.kind).toBe("group");
        expect(result.current.activeBotSessionNotice?.group?.id).toBe("squad");
    });

    it("switches activeBotDmTab to group immediately on openBotGroupSession and invalidates on returnToGroup", async () => {
        const groupWithSession: BotGroupProfile = {
            ...SAMPLE_GROUP,
            memberSessionIds: { eng: asSessionId("bg-eng-1") },
        };
        const setActiveGroupId = vi.fn();
        const invalidateSessionOpenRequest = vi.fn();
        const botCluster = {
            bots: SAMPLE_BOTS,
            groups: [groupWithSession],
            settled: true,
            activeGroupId: null,
            setActiveGroupId,
            botStatusById: {},
            peerDmUnreadByBotId: {},
            clearPeerDmUnread: vi.fn(),
        } as unknown as UseBotClusterResult;
        const client = {
            sessionList: vi.fn().mockResolvedValue({ sessions: [] }),
        } as unknown as TacoClient;

        let resolveOpen: ((ok: boolean) => void) | undefined;
        const openBotWorkspace = vi.fn(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveOpen = resolve;
                }),
        );

        const { result } = renderHook(
            () =>
                useBotDmNavigation({
                    client,
                    botCluster,
                    conversationMode: "bot",
                    activeCwd: makeBotCwd("eng"),
                    activeSid: "dm-eng-1",
                    uiLanguage: "en",
                    openBotWorkspace,
                    beginSessionOpenRequest: () => () => true,
                    invalidateSessionOpenRequest,
                }),
            { wrapper: queryWrapper().wrapper },
        );

        expect(result.current.activeBotDmTab).toBe("direct");

        act(() => {
            result.current.openBotGroupSession("eng", "squad");
        });

        expect(setActiveGroupId).toHaveBeenCalledWith(null);
        expect(openBotWorkspace).toHaveBeenCalledWith(
            makeBotCwd("eng"),
            asSessionId("bg-eng-1"),
            expect.any(Function),
        );
        expect(result.current.activeBotDmTab).toBe("group");
        expect(result.current.activeDisplaySid).toBe("bg-eng-1");

        act(() => {
            result.current.returnToGroup("squad");
        });
        expect(invalidateSessionOpenRequest).toHaveBeenCalledTimes(1);
        expect(setActiveGroupId).toHaveBeenLastCalledWith("squad");

        await act(async () => {
            resolveOpen?.(true);
            await Promise.resolve();
        });
    });

    it("renders inspect-trace button on bot messages only when memberSessionIds contains that bot", () => {
        const onInspectMemberSession = vi.fn();
        const groupWithSession: BotGroupProfile = {
            ...SAMPLE_GROUP,
            memberSessionIds: { eng: asSessionId("bg-eng-1") },
        };
        const messages: BotGroupMessage[] = [
            {
                msgId: "u1",
                groupId: groupWithSession.id,
                sender: { kind: "user", id: "user", name: "Owner" },
                content: "check this",
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
                createdAt: 1,
            },
            {
                msgId: "b1",
                groupId: groupWithSession.id,
                sender: { kind: "bot", id: "eng", name: "Engineer", handle: "eng" },
                content: "done",
                mentions: { all: false, botIds: [] },
                relayDepth: 1,
                createdAt: 2,
            },
            {
                msgId: "b2",
                groupId: groupWithSession.id,
                sender: { kind: "bot", id: "rev", name: "Reviewer", handle: "rev" },
                content: "no session yet",
                mentions: { all: false, botIds: [] },
                relayDepth: 1,
                createdAt: 3,
            },
        ];

        render(
            <ToastProvider>
                <BotGroupPane
                    group={groupWithSession}
                    bots={SAMPLE_BOTS}
                    messages={messages}
                    hasMore={false}
                    memberStatuses={{}}
                    onSend={vi.fn().mockResolvedValue(undefined)}
                    onAbort={vi.fn().mockResolvedValue(undefined)}
                    onLoadOlder={vi.fn().mockResolvedValue(undefined)}
                    onEditGroup={vi.fn()}
                    onDeleteGroup={vi.fn().mockResolvedValue(undefined)}
                    onInspectMemberSession={onInspectMemberSession}
                />
            </ToastProvider>,
        );

        const inspectBtns = screen.getAllByRole("button", { name: "bots.inspectGroupSession" });
        expect(inspectBtns).toHaveLength(1);
        fireEvent.click(inspectBtns[0] as HTMLElement);
        expect(onInspectMemberSession).toHaveBeenCalledWith("eng");
    });
});
