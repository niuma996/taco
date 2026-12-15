import type { BotProfile } from "@taco-ai/protocol";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolsDimensionPolicyBar } from "../../src/components/configuration/ToolsDimensionPolicyBar";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { queryWrapper } from "../helpers/queryWrapper";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

const sampleBot: BotProfile = {
    id: "researcher",
    name: "Researcher",
    handle: "research",
    description: "Research bot",
    toolsPolicy: {
        fsTools: "read-only",
        shell: "deny",
        subagents: "allow",
    },
    inheritGlobalInstructions: true,
    inheritGlobalMemory: true,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
};

describe("ToolsDimensionPolicyBar", () => {
    it("renders nothing in workspace mode", () => {
        const { container } = render(
            <ToolsDimensionPolicyBar
                client={{} as TacoClient}
                mode="workspace"
                targetCwd="/repo/taco"
            />,
            { ...queryWrapper() },
        );
        expect(container.firstChild).toBeNull();
    });

    it("edits IM chat tool policy and triggers onPolicyChanged", async () => {
        const user = userEvent.setup({ delay: null });
        const onPolicyChanged = vi.fn();
        const imPolicySetChatOverride = vi.fn(async () => ({ ok: true }));
        const client = {
            imPolicyGet: vi.fn(async () => ({
                resolved: {
                    tools: { fsTools: "deny", shell: "deny" },
                    commands: { mode: "ask" },
                    executionDir: { mode: "shared" },
                },
                sources: {},
            })),
            imPolicySetChatOverride,
        } as unknown as TacoClient;

        render(
            <ToolsDimensionPolicyBar
                client={client}
                mode="im"
                targetCwd="im://slack/U1/C1"
                onPolicyChanged={onPolicyChanged}
            />,
            { ...queryWrapper() },
        );

        await waitFor(() => {
            expect(screen.getByText("configModal.toolsPolicyImTitle")).toBeDefined();
        });

        await user.click(screen.getByRole("radio", { name: "configModal.toolsPolicyFsAllow" }));

        await waitFor(() => {
            expect(imPolicySetChatOverride).toHaveBeenCalledWith(
                expect.objectContaining({
                    channelId: "slack",
                    peerId: "U1",
                    chatId: "C1",
                    patch: { tools: { fsTools: "allow" } },
                }),
            );
            expect(onPolicyChanged).toHaveBeenCalledTimes(1);
        });
    });

    it("edits Bot subagents toggle, triggers onPolicyChanged, and shows callout when disabled", async () => {
        const user = userEvent.setup({ delay: null });
        const onUpdateBot = vi.fn(async () => ({}));
        const onPolicyChanged = vi.fn();

        const { rerender } = render(
            <ToolsDimensionPolicyBar
                client={{} as TacoClient}
                mode="bot"
                targetCwd="bot://researcher"
                bots={[sampleBot]}
                onUpdateBot={onUpdateBot}
                onPolicyChanged={onPolicyChanged}
            />,
            { ...queryWrapper() },
        );

        expect(screen.queryByText("configModal.toolsPolicySubagentsOffHint")).toBeNull();

        await user.click(screen.getByRole("switch", { name: "configModal.toolsPolicySubagents" }));

        await waitFor(() => {
            expect(onUpdateBot).toHaveBeenCalledWith({
                botId: "researcher",
                toolsPolicy: {
                    fsTools: "read-only",
                    shell: "deny",
                    subagents: "deny",
                },
            });
            expect(onPolicyChanged).toHaveBeenCalledTimes(1);
        });

        rerender(
            <ToolsDimensionPolicyBar
                client={{} as TacoClient}
                mode="bot"
                targetCwd="bot://researcher"
                bots={[
                    {
                        ...sampleBot,
                        toolsPolicy: { ...sampleBot.toolsPolicy, subagents: "deny" },
                    },
                ]}
                onUpdateBot={onUpdateBot}
                onPolicyChanged={onPolicyChanged}
            />,
        );

        expect(screen.getByText("configModal.toolsPolicySubagentsOffHint")).toBeDefined();
        const callout = screen
            .getByText("configModal.toolsPolicySubagentsOffHint")
            .closest(".ui-callout");
        expect(callout?.className).toContain("ui-callout--warn");
    });

    it("surfaces IM policy save errors in an alert callout", async () => {
        const user = userEvent.setup({ delay: null });
        const client = {
            imPolicyGet: vi.fn(async () => ({
                resolved: {
                    tools: { fsTools: "deny", shell: "deny" },
                    commands: { mode: "ask" },
                    executionDir: { mode: "shared" },
                },
                sources: {},
            })),
            imPolicySetChatOverride: vi.fn(async () => {
                throw new Error("policy write denied");
            }),
        } as unknown as TacoClient;

        render(<ToolsDimensionPolicyBar client={client} mode="im" targetCwd="im://slack/U1/C1" />, {
            ...queryWrapper(),
        });

        await waitFor(() => {
            expect(screen.getByText("configModal.toolsPolicyImTitle")).toBeDefined();
        });

        await user.click(screen.getByRole("radio", { name: "configModal.toolsPolicyFsAllow" }));

        await waitFor(() => {
            expect(screen.getByRole("alert").textContent).toContain("policy write denied");
        });
    });

    it("opens the current session's policy dialog from the IM bar", async () => {
        const user = userEvent.setup({ delay: null });
        const imPolicyGet = vi.fn(async () => ({
            channelId: "slack",
            scope: "chat",
            channelDefault: {},
            chatOverride: null,
            hasOverride: false,
            overrides: [],
            resolved: {
                tools: { fsTools: "deny", shell: "deny" },
                commands: { mode: "ask" },
                executionDir: { mode: "shared" },
                memory: { inheritManagedGlobal: false },
            },
            sources: {},
            rules: { allow: [], deny: [] },
        }));
        const client = {
            imPolicyGet,
            imPolicySetChatOverride: vi.fn(async () => ({ ok: true })),
            imPolicySetChannelDefault: vi.fn(async () => ({})),
            imPolicyClearChatOverride: vi.fn(async () => ({})),
        } as unknown as TacoClient;

        render(<ToolsDimensionPolicyBar client={client} mode="im" targetCwd="im://slack/U1/C1" />, {
            ...queryWrapper(),
        });

        await waitFor(() => {
            expect(screen.getByText("configModal.toolsPolicyImTitle")).toBeDefined();
        });
        expect(screen.queryByRole("dialog")).toBeNull();

        await user.click(screen.getByRole("button", { name: "configModal.toolsPolicyEditPolicy" }));

        const dialog = await screen.findByRole("dialog");
        // The dialog opens on the chat scope of the session being edited.
        expect(within(dialog).getByText("imPolicy.titleChat")).toBeTruthy();
        await waitFor(() => {
            expect(imPolicyGet).toHaveBeenCalledWith({
                channelId: "slack",
                peerId: "U1",
                chatId: "C1",
            });
        });
    });
});
