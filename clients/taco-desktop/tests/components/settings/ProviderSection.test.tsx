import type { ReactElement } from "react";
import { queryWrapper } from "../../helpers/queryWrapper";
/**
 * ProviderSection — deleting a custom provider must clear defaultProvider pointing at it.
 * Otherwise stale defaultProvider resolves to no catalog model and later session.create fails ('no model configured') despite UI showing a default model. Clearing it lets default-model lookup find the same model id on another provider.
 */

import type { CustomProviderConfig, ProviderView, WorkspaceId } from "@taco-ai/protocol";
import { cleanup, render as renderWithoutQueries, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProviderSection } from "../../../src/components/settings/ProviderSection";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";
import { applyGlobalConfig } from "../../../src/lib/globalConfig";

function render(ui: ReactElement) {
    return renderWithoutQueries(ui, queryWrapper());
}

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({
        t: (key: string) => key,
        i18n: { language: "en" },
    })),
}));

afterEach(cleanup);

const WS = "/tmp/ws" as WorkspaceId;

const RELAY: CustomProviderConfig = {
    id: "custom:relay",
    name: "Relay",
    api: "chatcomplete",
    baseUrl: "https://relay.example/v1",
    models: [{ id: "relay-fast" }],
};

const RELAY_VIEW: ProviderView = {
    id: RELAY.id,
    name: RELAY.name,
    configured: true,
    custom: true,
    models: [{ provider: RELAY.id, id: "relay-fast", origin: "custom" }],
};

function makeClient(settingsWrite: TacoClient["settingsWrite"]): TacoClient {
    return {
        settingsWrite,
        providersList: () => Promise.resolve({ providers: [RELAY_VIEW] }),
    } as unknown as TacoClient;
}

const BUILTIN_VIEW: ProviderView = {
    id: "anthropic",
    name: "Anthropic",
    configured: true,
    custom: false,
    models: [{ provider: "anthropic", id: "claude-sonnet", origin: "builtin" }],
};

/** A client whose catalog mixes a built-in provider with the custom relay. */
function makeIconClient(): TacoClient {
    return {
        settingsWrite: vi.fn().mockResolvedValue({ global: {} }),
        providersList: () => Promise.resolve({ providers: [BUILTIN_VIEW, RELAY_VIEW] }),
    } as unknown as TacoClient;
}

async function openRelay(client: TacoClient, global: Record<string, unknown>) {
    // Seed the global-config cache directly — the section reads its fields from
    // there, and the save path refreshes it via applyGlobalConfig on success.
    applyGlobalConfig(global as never);
    render(<ProviderSection client={client} workspace={WS} />);
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByLabelText("Relay — settings.providerConfigured"));
    return user;
}

describe("ProviderSection — deleting the default custom provider", () => {
    it("clears defaultProvider when it names the deleted provider", async () => {
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });
        const client = makeClient(settingsWrite as unknown as TacoClient["settingsWrite"]);
        const user = await openRelay(client, {
            defaultModel: "relay-fast",
            defaultProvider: RELAY.id,
            customProviders: [RELAY],
        });

        // Delete is gated behind a confirm that names the consequence.
        await user.click(screen.getByRole("button", { name: "settings.customProviderDeleteBtn" }));
        expect(settingsWrite).not.toHaveBeenCalled();
        expect(screen.getByText("settings.customProviderDeleteConfirmDefault")).toBeTruthy();
        await user.click(
            screen.getByRole("button", { name: "settings.customProviderDeleteConfirmBtn" }),
        );

        await waitFor(() => expect(settingsWrite).toHaveBeenCalled());
        const patch = (settingsWrite.mock.calls[0] as [{ global: Record<string, unknown> }])[0]
            .global;
        expect(patch.customProviders).toEqual([]);
        expect(patch.apiKeys).toEqual({ [RELAY.id]: "" });
        // defaultModel is kept — only the now-dangling provider qualifier goes.
        expect("defaultProvider" in patch).toBe(true);
        // JSON-RPC needs an explicit null to clear the persisted scalar;
        // undefined-valued properties are omitted during serialization.
        expect(patch.defaultProvider).toBeNull();
    });

    it("leaves defaultProvider alone when it names a different provider", async () => {
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });
        const client = makeClient(settingsWrite as unknown as TacoClient["settingsWrite"]);
        const user = await openRelay(client, {
            defaultModel: "MiniMax-M2",
            defaultProvider: "minimax-cn",
            customProviders: [RELAY],
        });

        await user.click(screen.getByRole("button", { name: "settings.customProviderDeleteBtn" }));
        expect(screen.getByText("settings.customProviderDeleteConfirmPlain")).toBeTruthy();
        await user.click(
            screen.getByRole("button", { name: "settings.customProviderDeleteConfirmBtn" }),
        );

        await waitFor(() => expect(settingsWrite).toHaveBeenCalled());
        const patch = (settingsWrite.mock.calls[0] as [{ global: Record<string, unknown> }])[0]
            .global;
        expect("defaultProvider" in patch).toBe(false);
    });

    it("cancelling the confirm does not delete", async () => {
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });
        const client = makeClient(settingsWrite as unknown as TacoClient["settingsWrite"]);
        const user = await openRelay(client, {
            defaultModel: "relay-fast",
            defaultProvider: RELAY.id,
            customProviders: [RELAY],
        });

        await user.click(screen.getByRole("button", { name: "settings.customProviderDeleteBtn" }));
        await user.click(screen.getByRole("button", { name: "settings.providerCancel" }));
        expect(settingsWrite).not.toHaveBeenCalled();
    });
});

describe("ProviderSection — brand marks", () => {
    it("paints a vendored mask for a built-in provider", async () => {
        applyGlobalConfig({ customProviders: [] } as never);
        render(<ProviderSection client={makeIconClient()} workspace={WS} />);
        await screen.findByLabelText("Anthropic — settings.providerConfigured");
        const card = screen.getByLabelText("Anthropic — settings.providerConfigured");
        const icon = card.querySelector(".provider-icon");
        expect(icon).toBeTruthy();
        expect(icon?.classList.contains("provider-icon--fallback")).toBe(false);
        // The vendored SVG is applied as a data-URI mask over the element's
        // background, so the colour follows the theme.
        expect((icon as HTMLElement).style.maskImage).toContain("data:image/svg+xml");
    });

    it("falls back to a neutral mark for a custom provider", async () => {
        applyGlobalConfig({ customProviders: [RELAY] } as never);
        render(<ProviderSection client={makeIconClient()} workspace={WS} />);
        await screen.findByLabelText("Relay — settings.providerConfigured");
        const card = screen.getByLabelText("Relay — settings.providerConfigured");
        const icon = card.querySelector(".provider-icon");
        expect(icon?.classList.contains("provider-icon--fallback")).toBe(true);
    });

    it("keeps the status dot outside the title line, in the card corner", async () => {
        applyGlobalConfig({ customProviders: [] } as never);
        render(<ProviderSection client={makeIconClient()} workspace={WS} />);
        await screen.findByLabelText("Anthropic — settings.providerConfigured");
        const card = screen.getByLabelText("Anthropic — settings.providerConfigured");
        const dot = card.querySelector(".provider-card__status");
        expect(dot).toBeTruthy();
        // The dot is a direct child of the card, not of the title line.
        expect(dot?.parentElement).toBe(card);
        expect(card.querySelector(".provider-card__name .provider-card__status")).toBeNull();
    });
});

describe("ProviderSection — unchanged built-in configuration", () => {
    it("closes an unedited built-in modal without writing settings for unchanged extras", async () => {
        const user = userEvent.setup({ delay: null });
        const extras = [
            {
                id: "extra-model",
                name: "Extra model",
                contextWindow: 200000,
                maxTokens: 8192,
                reasoning: false,
                input: ["text", "image"],
            },
        ];
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });
        const client = {
            settingsWrite,
            providersList: vi.fn().mockResolvedValue({
                providers: [
                    {
                        ...BUILTIN_VIEW,
                        models: [
                            ...BUILTIN_VIEW.models,
                            ...extras.map((model) => ({
                                ...model,
                                provider: BUILTIN_VIEW.id,
                                origin: "extra",
                            })),
                        ],
                    },
                ],
            }),
        } as unknown as TacoClient;
        applyGlobalConfig({
            providerExtraModels: { [BUILTIN_VIEW.id]: extras },
            customProviders: [],
        } as never);
        render(<ProviderSection client={client} workspace={WS} />);
        await user.click(await screen.findByLabelText("Anthropic — settings.providerConfigured"));
        const saveButton = screen.getByRole("button", {
            name: "settings.providerSaveKey",
        }) as HTMLButtonElement;
        await waitFor(() => expect(saveButton.disabled).toBe(false));
        await user.click(saveButton);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(settingsWrite).not.toHaveBeenCalled();
    });
});

describe("ProviderSection — provider card grid", () => {
    it("renders one flat card per provider", async () => {
        applyGlobalConfig({ customProviders: [] } as never);
        const { container } = render(<ProviderSection client={makeIconClient()} workspace={WS} />);
        await screen.findByLabelText("Anthropic — settings.providerConfigured");
        expect(container.querySelector(".provider-grid")).toBeTruthy();
        expect(container.querySelectorAll(".provider-card")).toHaveLength(2);
    });

    it("hides classifier-only providers while keeping shared providers", async () => {
        applyGlobalConfig({ customProviders: [] } as never);
        const client = {
            settingsWrite: vi.fn().mockResolvedValue({ global: {} }),
            providersList: () =>
                Promise.resolve({
                    providers: [
                        BUILTIN_VIEW,
                        {
                            id: "typesafe",
                            name: "TypeSafe",
                            configured: false,
                            custom: false,
                            models: [],
                            classifierModels: [{ provider: "typesafe", id: "jev-latest" }],
                        },
                        {
                            id: "baseten",
                            name: "Baseten",
                            configured: false,
                            custom: false,
                            models: [{ provider: "baseten", id: "llama-3", origin: "builtin" }],
                            classifierModels: [{ provider: "baseten", id: "bison-1" }],
                        },
                    ],
                }),
        } as unknown as TacoClient;
        const { container } = render(<ProviderSection client={client} workspace={WS} />);
        await screen.findByLabelText("Anthropic — settings.providerConfigured");
        expect(screen.queryByLabelText(/TypeSafe/)).toBeNull();
        expect(screen.getByLabelText("Baseten — settings.providerNotConfigured")).toBeTruthy();
        expect(container.querySelectorAll(".provider-card")).toHaveLength(2);
    });
});

describe("ProviderSection — clearing a built-in provider key", () => {
    it("writes the empty-string removal sentinel for the provider's key", async () => {
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });
        const client = {
            settingsWrite,
            providersList: () => Promise.resolve({ providers: [BUILTIN_VIEW] }),
        } as unknown as TacoClient;
        applyGlobalConfig({ apiKeys: { anthropic: { mask: "sk-ant-…AbCd" } } } as never);
        render(<ProviderSection client={client} workspace={WS} />);
        const user = userEvent.setup({ delay: null });
        await user.click(await screen.findByLabelText("Anthropic — settings.providerConfigured"));
        await user.click(await screen.findByRole("button", { name: "settings.providerClearKey" }));
        await user.click(
            await screen.findByRole("button", { name: "settings.providerClearKeyConfirmBtn" }),
        );

        await waitFor(() => expect(settingsWrite).toHaveBeenCalled());
        const patch = (settingsWrite.mock.calls[0] as [{ global: Record<string, unknown> }])[0]
            .global;
        expect(patch.apiKeys).toEqual({ anthropic: "" });
    });
});
