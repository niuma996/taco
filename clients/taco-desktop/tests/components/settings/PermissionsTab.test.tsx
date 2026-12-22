import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PermissionsTab } from "../../../src/components/settings/PermissionsTab";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({
        t: (key: string) => key,
        i18n: { language: "en" },
    })),
}));

// The mocked t() echoes its key, so this is the remove buttons' accessible name.
const REMOVE = "settings.permissionsRemoveRule";

afterEach(cleanup);

beforeEach(async () => {
    const { loadGlobalConfig: load } = await import("../../../src/lib/globalConfig");
    await load({
        settingsGet: () =>
            Promise.resolve({
                global: { commandPermissions: { mode: "auto", allow: ["a", "b", "c"] } },
            }),
        settingsWrite: () => Promise.reject(new Error("not used in this test")),
    } as unknown as TacoClient);
});

describe("PermissionsTab — approval mode", () => {
    it("changes the approval mode through option cards", async () => {
        const settingsWrite = vi.fn(async () => ({
            global: { commandPermissions: { mode: "ask", allow: [], deny: [] } },
        }));
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: [], deny: [] } },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);
        render(<PermissionsTab client={client} />);

        expect(screen.queryByRole("combobox", { name: "settings.permissionsMode" })).toBeNull();
        await userEvent
            .setup({ delay: null })
            .click(screen.getByRole("radio", { name: /settings.permissionsAsk/ }));

        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: { commandPermissionsEdit: { mode: "ask" } },
            }),
        );
    });
});

describe("PermissionsTab — removeRule", () => {
    it("removes the rule from the rendered list after settings.write succeeds", async () => {
        const settingsWrite = vi.fn().mockResolvedValue({
            global: {
                commandPermissions: { mode: "auto", allow: ["a", "c"], deny: [] },
            },
        });
        const client = {
            settingsGet: () =>
                Promise.resolve({
                    global: { commandPermissions: { mode: "auto", allow: ["a", "b", "c"] } },
                }),
            settingsWrite,
        } as unknown as TacoClient;

        const user = userEvent.setup({ delay: null });
        render(<PermissionsTab client={client} />);

        // Three rules initially.
        await waitFor(() => {
            expect(screen.getAllByRole("button", { name: REMOVE })).toHaveLength(3);
        });

        // Click the × on the second rule ("b").
        const removeButtons = screen.getAllByRole("button", { name: REMOVE });
        expect(removeButtons.length).toBeGreaterThan(1);
        const secondRemove = removeButtons[1];
        if (!secondRemove) throw new Error("expected at least two remove buttons");
        await user.click(secondRemove);

        // Removal edits global config, so it goes through the shared confirm dialog.
        await user.click(
            await screen.findByRole("button", { name: "settings.permissionsRemoveConfirm" }),
        );

        // Send only the removed rule; the server preserves newer rules.
        await waitFor(() => {
            expect(settingsWrite).toHaveBeenCalledTimes(1);
            const calls = settingsWrite.mock.calls;
            const firstCall = calls[0];
            if (!firstCall) throw new Error("expected settingsWrite to be called");
            expect(firstCall[0]).toEqual({
                global: { commandPermissionsEdit: { removeAllow: ["b"] } },
            });
        });

        // UI must update to reflect the new state.
        await waitFor(() => {
            expect(screen.getAllByRole("button", { name: REMOVE })).toHaveLength(2);
        });
        expect(screen.queryByText("b")).toBeNull();
    });
});

describe("PermissionsTab — blacklist editing", () => {
    it("adds and removes blacklist rules without changing the whitelist", async () => {
        let permissions = {
            mode: "ask",
            allowedDirectories: ["/workspace/extra"],
            allow: ["git diff"],
            deny: ["git reset *"],
        };
        const settingsWrite = vi.fn(async (patch) => {
            const edit = patch.global.commandPermissionsEdit;
            permissions = {
                ...permissions,
                deny: [
                    ...permissions.deny.filter((r) => !(edit.removeDeny ?? []).includes(r)),
                    ...(edit.addDeny ?? []),
                ],
            };
            return { global: { commandPermissions: permissions } };
        });
        const client = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: {
                        mode: "ask",
                        allowedDirectories: ["/workspace/extra"],
                        allow: ["git diff"],
                        deny: ["git reset *"],
                    },
                },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<PermissionsTab client={client} />);
        await user.click(screen.getByRole("combobox", { name: "settings.permissionsRuleType" }));
        await user.click(
            await screen.findByRole("option", { name: "settings.permissionsDenyList" }),
        );
        expect(screen.getByText("git reset *")).toBeTruthy();
        const editableRules = document.querySelector<HTMLElement>(".permission-rule-list");
        if (!editableRules) throw new Error("expected editable permission rules");
        expect(within(editableRules).queryByText("git diff")).toBeNull();
        await user.type(screen.getByRole("textbox"), "bash *");
        await user.click(screen.getByRole("button", { name: "settings.permissionsAddRule" }));
        await waitFor(() =>
            expect(settingsWrite).toHaveBeenLastCalledWith({
                global: {
                    commandPermissionsEdit: { addDeny: ["bash *"] },
                },
            }),
        );
        const firstRemove = screen.getAllByRole("button", { name: REMOVE })[0];
        if (!firstRemove) throw new Error("expected a blacklist remove button");
        await user.click(firstRemove);
        await user.click(
            await screen.findByRole("button", { name: "settings.permissionsRemoveConfirm" }),
        );
        await waitFor(() =>
            expect(settingsWrite).toHaveBeenLastCalledWith({
                global: {
                    commandPermissionsEdit: { removeDeny: ["git reset *"] },
                },
            }),
        );
    });
});

describe("PermissionsTab — failed save", () => {
    it("keeps the typed rule when saving fails", async () => {
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "ask", allow: [], deny: [] } },
            }),
            settingsWrite: vi.fn(async () => {
                throw new Error("disk full");
            }),
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<PermissionsTab client={client} />);
        const input = screen.getByRole("textbox") as HTMLInputElement;
        await user.type(input, "pnpm test");
        await user.click(screen.getByRole("button", { name: "settings.permissionsAddRule" }));
        await waitFor(() => expect(screen.getByText("disk full")).toBeTruthy());
        expect(input.value).toBe("pnpm test");
    });
});

describe("PermissionsTab — built-in allowlist", () => {
    it("shows built-in read-only commands separately from editable rules", () => {
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "ask", allow: [], deny: [] } },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;

        return import("../../../src/lib/globalConfig").then(async ({ loadGlobalConfig }) => {
            await loadGlobalConfig(client);
            render(<PermissionsTab client={client} />);
            expect(screen.getByText("settings.permissionsBuiltinAllowList")).toBeTruthy();
            expect(screen.getByText("git status")).toBeTruthy();
            expect(screen.getByText("git diff")).toBeTruthy();
            expect(screen.getByText("settings.permissionsBuiltinAllowListDesc")).toBeTruthy();
            expect(screen.queryAllByRole("button", { name: REMOVE })).toHaveLength(0);
        });
    });
});

describe("PermissionsTab — empty rule lists", () => {
    it("shows the empty state for both allow and deny lists", async () => {
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "ask", allow: [], deny: [] } },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<PermissionsTab client={client} />);

        expect(screen.getByText("settings.permissionsNoRules")).toBeTruthy();
        await user.click(screen.getByRole("combobox", { name: "settings.permissionsRuleType" }));
        await user.click(
            await screen.findByRole("option", { name: "settings.permissionsDenyList" }),
        );
    });
});

describe("PermissionsTab — shared primitives", () => {
    it("picks the default approval mode with a segmented control", async () => {
        const settingsWrite = vi.fn(async () => ({
            global: { commandPermissions: { mode: "ask", allow: [], deny: [] } },
        }));
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: [], deny: [] } },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);
        render(<PermissionsTab client={client} />);

        const group = screen.getByRole("radiogroup", { name: "settings.permissionsMode" });
        expect(group).toBeTruthy();
        expect(within(group).getByRole("radio", { name: "settings.permissionsAuto" })).toBeTruthy();
        expect(within(group).getByRole("radio", { name: "settings.permissionsFull" })).toBeTruthy();

        await userEvent
            .setup({ delay: null })
            .click(screen.getByRole("radio", { name: "settings.permissionsAsk" }));

        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: { commandPermissionsEdit: { mode: "ask" } },
            }),
        );
    });

    it("shows full-access warning, defaults without configured classifiers, and picks a configured classifier", async () => {
        const settingsWrite = vi.fn(async () => ({
            global: {
                commandPermissions: {
                    mode: "auto",
                    allow: [],
                    deny: [],
                    decisionModel: "typesafe/jev-latest",
                },
            },
        }));
        const fullClient = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: { mode: "full", allow: [], deny: [] },
                    sandboxStatus: { backend: "seatbelt", available: true },
                },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(fullClient);
        render(<PermissionsTab client={fullClient} />);
        expect(screen.getByText("settings.permissionsFullWarn")).toBeTruthy();
        expect(screen.getByText("settings.permissionsDecisionModelTitle")).toBeTruthy();
        expect(screen.getByText("settings.permissionsDecisionModelEmptyDesc")).toBeTruthy();
        expect(screen.getByText("settings.permissionsDecisionModelDefault")).toBeTruthy();
        expect(
            screen.queryByRole("button", { name: "settings.permissionsDecisionModelDefault" }),
        ).toBeNull();

        cleanup();
        const autoClient = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: [], deny: [] } },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        await loadGlobalConfig(autoClient);
        const user = userEvent.setup({ delay: null });
        render(
            <PermissionsTab
                client={autoClient}
                classifierOptions={[{ provider: "typesafe", id: "jev-latest", name: "Jev" }]}
            />,
        );
        expect(screen.getByText("settings.permissionsDecisionModelDesc")).toBeTruthy();
        await user.click(
            screen.getByRole("button", { name: "settings.permissionsDecisionModelDefault" }),
        );
        await user.click(await screen.findByText("Jev"));
        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: {
                    commandPermissionsEdit: { decisionModel: "typesafe/jev-latest" },
                },
            }),
        );
    });

    it("renders optional decision section and configures a dedicated decision provider", async () => {
        const settingsWrite = vi.fn(async () => ({
            global: {
                commandPermissions: {
                    mode: "auto",
                    allow: [],
                    deny: [],
                    decisionModel: "typesafe/jev-latest",
                },
            },
        }));
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: [], deny: [] } },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);

        const onRefreshModels = vi.fn();
        const user = userEvent.setup({ delay: null });
        const { container } = render(
            <PermissionsTab
                client={client}
                onRefreshModels={onRefreshModels}
                decisionProviders={[
                    {
                        id: "typesafe",
                        name: "TypeSafe",
                        configured: false,
                        custom: false,
                        baseUrl: "https://api.typesafe.ai/v1/",
                        models: [],
                        classifierModels: [
                            {
                                provider: "typesafe",
                                id: "jev-latest",
                                name: "Jev",
                                api: "typesafe-system-one",
                            },
                        ],
                    },
                    {
                        id: "openai",
                        name: "OpenAI",
                        configured: true,
                        custom: false,
                        models: [{ provider: "openai", id: "gpt-5", origin: "builtin" }],
                        classifierModels: [
                            {
                                provider: "openai",
                                id: "gpt-6-luna",
                                name: "GPT-6 Luna",
                                api: "openai-decisions",
                            },
                        ],
                    },
                ]}
            />,
        );

        expect(screen.getByText("settings.optionalBadge")).toBeTruthy();
        expect(screen.getByText("settings.permissionsDecisionIntro")).toBeTruthy();
        expect(screen.getByText("settings.permissionsDecisionChain")).toBeTruthy();

        const details = container.querySelector(
            ".permission-decision-providers",
        ) as HTMLDetailsElement;
        expect(details).toBeTruthy();
        expect(details.open).toBe(false);

        await user.click(screen.getByText("settings.decisionProvidersToggle"));
        expect(details.open).toBe(true);
        expect(screen.getByText("settings.decisionProviderDedicated")).toBeTruthy();
        expect(screen.getByText("settings.decisionProviderSharedKey")).toBeTruthy();

        await user.click(screen.getByLabelText("TypeSafe — settings.providerNotConfigured"));
        const keyInput = screen.getByPlaceholderText("settings.providerKeyPlaceholder");
        await user.type(keyInput, "ts-secret");
        await user.click(
            screen.getByRole("button", { name: "settings.decisionProviderSaveAndUse" }),
        );

        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: {
                    apiKeys: { typesafe: "ts-secret" },
                    commandPermissionsEdit: { decisionModel: "typesafe/jev-latest" },
                },
            }),
        );
        expect(onRefreshModels).toHaveBeenCalled();
    });

    it("shows every rule as a rule chip", async () => {
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: ["git diff"], deny: [] } },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);
        const { container } = render(<PermissionsTab client={client} />);

        await waitFor(() => {
            expect(container.querySelectorAll(".ui-rule-chip")).toHaveLength(1);
        });
        expect(container.querySelector(".ui-rule-chip")?.textContent).toBe("git diff");
    });

    it("groups the built-in read-only commands as badges", async () => {
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: [], deny: [] } },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);
        const { container } = render(<PermissionsTab client={client} />);

        const badges = Array.from(container.querySelectorAll(".ui-badge"));
        const commands = badges.map((badge) => badge.textContent);
        expect(commands).toContain("git status");
        expect(commands).toContain("git diff");
    });
});

describe("PermissionsTab — approval mode while saving", () => {
    it("locks the approval picker while a save is in flight", async () => {
        // A settings write that never settles keeps the tab in its saving
        // state — the picker must not accept another mode meanwhile.
        const settingsWrite = vi.fn(() => new Promise(() => {}));
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: [], deny: [] } },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);

        const user = userEvent.setup({ delay: null });
        render(<PermissionsTab client={client} />);
        await user.click(screen.getByRole("radio", { name: "settings.permissionsAsk" }));

        await waitFor(() => {
            const ask = screen.getByRole("radio", {
                name: "settings.permissionsAsk",
            }) as HTMLButtonElement;
            expect(ask.disabled).toBe(true);
        });
    });

    it("lets users select any displayed classifier model chip and keeps modal open on save failure", async () => {
        const settingsWrite = vi
            .fn()
            .mockRejectedValueOnce(new Error("invalid key"))
            .mockResolvedValueOnce({
                global: {
                    commandPermissions: {
                        mode: "auto",
                        allow: [],
                        deny: [],
                        decisionModel: "typesafe/jev-fast",
                    },
                },
            });
        const client = {
            settingsGet: async () => ({
                global: { commandPermissions: { mode: "auto", allow: [], deny: [] } },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);

        const user = userEvent.setup({ delay: null });
        render(
            <PermissionsTab
                client={client}
                decisionProviders={[
                    {
                        id: "typesafe",
                        name: "TypeSafe",
                        configured: false,
                        custom: false,
                        models: [],
                        classifierModels: [
                            { provider: "typesafe", id: "jev-latest", name: "Jev Latest" },
                            { provider: "typesafe", id: "jev-fast", name: "Jev Fast" },
                        ],
                    },
                ]}
            />,
        );

        await user.click(screen.getByText("settings.decisionProvidersToggle"));
        await user.click(screen.getByLabelText("TypeSafe — settings.providerNotConfigured"));
        await user.type(
            screen.getByPlaceholderText("settings.providerKeyPlaceholder"),
            "ts-secret",
        );
        await user.click(screen.getByRole("button", { name: "Jev Fast" }));

        await user.click(
            screen.getByRole("button", { name: "settings.decisionProviderSaveAndUse" }),
        );
        await waitFor(() =>
            expect(within(screen.getByRole("dialog")).getByText("invalid key")).toBeTruthy(),
        );
        // Modal remains open on save failure.
        expect(screen.getByPlaceholderText("settings.providerKeyPlaceholder")).toBeTruthy();

        await user.click(
            screen.getByRole("button", { name: "settings.decisionProviderSaveAndUse" }),
        );
        await waitFor(() =>
            expect(settingsWrite).toHaveBeenLastCalledWith({
                global: {
                    apiKeys: { typesafe: "ts-secret" },
                    commandPermissionsEdit: { decisionModel: "typesafe/jev-fast" },
                },
            }),
        );
    });
});

describe("PermissionsTab — command sandbox", () => {
    it("renders runtime sandbox status badges and toggles sandbox.enabled via settingsWrite", async () => {
        const settingsWrite = vi.fn(async () => ({
            global: {
                commandPermissions: { mode: "auto", allow: [], deny: [] },
                sandbox: { enabled: false },
                sandboxStatus: { backend: "seatbelt", available: true },
            },
        }));
        const client = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: { mode: "auto", allow: [], deny: [] },
                    sandboxStatus: { backend: "seatbelt", available: true },
                },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);

        const user = userEvent.setup({ delay: null });
        render(<PermissionsTab client={client} />);

        const toggle = screen.getByRole("switch", { name: "settings.sandboxEnableTitle" });
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        expect(screen.getByText("settings.sandboxBadgeActive")).toBeTruthy();

        await user.click(toggle);
        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: { sandbox: { enabled: false } },
            }),
        );
        await waitFor(() => {
            expect(screen.getByText("settings.sandboxBadgeOff")).toBeTruthy();
        });
    });

    it("shows unavailable warning and unsandboxed full-access warning on Windows fallback", async () => {
        const client = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: { mode: "full", allow: [], deny: [] },
                    sandbox: { enabled: true },
                    sandboxStatus: {
                        backend: "none",
                        available: false,
                        reason: "windows_unsupported",
                    },
                },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);

        render(<PermissionsTab client={client} />);
        expect(screen.getByText("settings.sandboxBadgeUnavailable")).toBeTruthy();
        expect(screen.getByText("settings.sandboxUnavailableWindows")).toBeTruthy();
        expect(screen.getByText("settings.permissionsFullUnsandboxedWarn")).toBeTruthy();
    });

    it("shows unsandboxed full-access warning when sandboxStatus is missing", async () => {
        const client = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: { mode: "full", allow: [], deny: [] },
                    sandbox: { enabled: true },
                },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);

        render(<PermissionsTab client={client} />);
        expect(screen.getByText("settings.permissionsFullUnsandboxedWarn")).toBeTruthy();
    });

    it("persists sandbox network and toolchain cache settings and shows Linux troubleshooting", async () => {
        let sandboxState = {
            enabled: true,
            network: "allow" as "allow" | "deny",
            allowToolchainCaches: true,
        };
        const settingsWrite = vi.fn(
            async (patch: { global?: { sandbox?: Partial<typeof sandboxState> } }) => {
                sandboxState = { ...sandboxState, ...(patch.global?.sandbox ?? {}) };
                return {
                    global: {
                        commandPermissions: { mode: "auto", allow: [], deny: [] },
                        sandbox: sandboxState,
                        sandboxStatus: {
                            backend: "bwrap",
                            available: false,
                            reason: "bwrap_userns_blocked",
                            detail: "Operation not permitted",
                        },
                    },
                };
            },
        );
        const client = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: { mode: "auto", allow: [], deny: [] },
                    sandbox: sandboxState,
                    sandboxStatus: {
                        backend: "bwrap",
                        available: false,
                        reason: "bwrap_userns_blocked",
                        detail: "Operation not permitted",
                    },
                },
            }),
            settingsWrite,
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(client);

        const user = userEvent.setup({ delay: null });
        render(<PermissionsTab client={client} />);

        const netGroup = screen.getByRole("radiogroup", { name: "settings.sandboxNetworkTitle" });
        await user.click(
            within(netGroup).getByRole("radio", { name: "settings.sandboxNetworkDeny" }),
        );
        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: { sandbox: { network: "deny" } },
            }),
        );

        const cacheToggle = screen.getByRole("switch", { name: "settings.sandboxCachesTitle" });
        await user.click(cacheToggle);
        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: { sandbox: { allowToolchainCaches: false } },
            }),
        );

        expect(screen.getByText("settings.sandboxTroubleshootTitle")).toBeTruthy();
        expect(screen.getByText("settings.sandboxTroubleshootBwrapUserns")).toBeTruthy();
        expect(screen.getByText("Operation not permitted")).toBeTruthy();
    });

    it("renders basic Windows isolation honestly and handles missing helper status", async () => {
        const basicClient = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: { mode: "full", allow: [], deny: [] },
                    sandbox: { enabled: true },
                    sandboxStatus: {
                        backend: "windows-restricted",
                        available: true,
                        isolationLevel: "basic",
                    },
                },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;
        const { loadGlobalConfig } = await import("../../../src/lib/globalConfig");
        await loadGlobalConfig(basicClient);

        render(<PermissionsTab client={basicClient} />);
        expect(screen.getByText("settings.sandboxBadgeBasic")).toBeTruthy();
        expect(screen.getByText("settings.sandboxBasicWindowsDesc")).toBeTruthy();
        expect(screen.getByText("settings.permissionsFullUnsandboxedWarn")).toBeTruthy();
        const basicNetGroup = screen.getByRole("radiogroup", {
            name: "settings.sandboxNetworkTitle",
        });
        expect(
            (
                within(basicNetGroup).getByRole("radio", {
                    name: "settings.sandboxNetworkDeny",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(true);
        expect(
            (
                screen.getByRole("switch", {
                    name: "settings.sandboxCachesTitle",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(true);

        cleanup();
        const missingClient = {
            settingsGet: async () => ({
                global: {
                    commandPermissions: { mode: "auto", allow: [], deny: [] },
                    sandbox: { enabled: true },
                    sandboxStatus: {
                        backend: "windows-restricted",
                        available: false,
                        reason: "windows_helper_missing",
                    },
                },
            }),
            settingsWrite: vi.fn(),
        } as unknown as TacoClient;
        await loadGlobalConfig(missingClient);

        render(<PermissionsTab client={missingClient} />);
        expect(screen.getByText("settings.sandboxBadgeUnavailable")).toBeTruthy();
        expect(screen.getByText("settings.sandboxUnavailableWinHelperMissing")).toBeTruthy();
    });
});
