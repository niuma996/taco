import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { ChannelsPane, type ChannelsPaneProps } from "../../src/views/ChannelsPane";
import { queryWrapper } from "../helpers/queryWrapper";

afterEach(cleanup);

it("toggles artifact delivery from the configured channel card", () => {
    const onSetArtifactsEnabled = vi.fn();
    const props: ChannelsPaneProps = {
        client: {} as TacoClient,
        status: {
            available: [],
            configured: [
                {
                    channelId: "wechat",
                    name: "wechat",
                    state: "connected",
                    configured: true,
                    artifactDelivery: { enabled: false },
                },
            ],
            failed: [],
        },
        loading: false,
        error: null,
        savingId: null,
        installingId: null,
        pendingRestart: false,
        restarting: false,
        onCreate: vi.fn(),
        onRestart: vi.fn(),
        onBind: vi.fn(),
        onRebind: vi.fn(),
        onRetry: vi.fn(),
        onInstallSdk: vi.fn(),
        onUnbind: vi.fn(),
        onSetArtifactsEnabled,
        conversations: [],
        conversationsLoading: false,
        conversationsError: null,
        conversationsUnread: 0,
        onOpenConversation: vi.fn(),
        activeCwd: "/workspace",
        markConversationsSeen: vi.fn(),
    };
    render(<ChannelsPane {...props} />, { wrapper: queryWrapper().wrapper });
    const toggle = screen.getByRole("switch", { name: "channels.artifactsEnabled" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(onSetArtifactsEnabled).toHaveBeenCalledWith("wechat", true);
});

it("shows prerequisite warning and triggers one-click enable when policy is incomplete", () => {
    const onEnableArtifactPrerequisites = vi.fn();
    const props: ChannelsPaneProps = {
        client: {} as TacoClient,
        status: {
            available: [],
            configured: [
                {
                    channelId: "wechat",
                    name: "wechat",
                    state: "connected",
                    configured: true,
                    artifactDelivery: { enabled: true, missingPrerequisites: ["perChat"] },
                },
            ],
            failed: [],
        },
        loading: false,
        error: null,
        savingId: null,
        installingId: null,
        pendingRestart: false,
        restarting: false,
        onCreate: vi.fn(),
        onRestart: vi.fn(),
        onBind: vi.fn(),
        onRebind: vi.fn(),
        onRetry: vi.fn(),
        onInstallSdk: vi.fn(),
        onUnbind: vi.fn(),
        onSetArtifactsEnabled: vi.fn(),
        onEnableArtifactPrerequisites,
        conversations: [],
        conversationsLoading: false,
        conversationsError: null,
        conversationsUnread: 0,
        onOpenConversation: vi.fn(),
        activeCwd: "/workspace",
        markConversationsSeen: vi.fn(),
    };
    render(<ChannelsPane {...props} />, { wrapper: queryWrapper().wrapper });
    expect(
        screen.getByText(/channels.artifactsMissingPerChat.*channels.artifactsChannelScope/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "channels.artifactsEnablePerChat" }));
    expect(onEnableArtifactPrerequisites).toHaveBeenCalledWith("wechat", ["perChat"]);
});

it("notes chat-override coverage when channel default is missing prerequisites", () => {
    const props: ChannelsPaneProps = {
        client: {} as TacoClient,
        status: {
            available: [],
            configured: [
                {
                    channelId: "wecom",
                    name: "wecom",
                    state: "connected",
                    configured: true,
                    artifactDelivery: {
                        enabled: true,
                        missingPrerequisites: ["fsTools"],
                        hasReadyChatOverride: true,
                    },
                },
            ],
            failed: [],
        },
        loading: false,
        error: null,
        savingId: null,
        installingId: null,
        pendingRestart: false,
        restarting: false,
        onCreate: vi.fn(),
        onRestart: vi.fn(),
        onBind: vi.fn(),
        onRebind: vi.fn(),
        onRetry: vi.fn(),
        onInstallSdk: vi.fn(),
        onUnbind: vi.fn(),
        onSetArtifactsEnabled: vi.fn(),
        onEnableArtifactPrerequisites: vi.fn(),
        conversations: [],
        conversationsLoading: false,
        conversationsError: null,
        conversationsUnread: 0,
        onOpenConversation: vi.fn(),
        activeCwd: "/workspace",
        markConversationsSeen: vi.fn(),
    };
    render(<ChannelsPane {...props} />, { wrapper: queryWrapper().wrapper });
    expect(
        screen.getByText(
            /channels.artifactsMissingFsToolsChatOverride.*channels.artifactsChannelScope/,
        ),
    ).toBeTruthy();
});
