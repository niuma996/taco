import type { ExtensionsStatusResult } from "@taco-ai/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigurationPluginsController } from "../../src/components/configuration/ConfigurationControllers";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { applyGlobalConfig } from "../../src/lib/globalConfig";
import { PluginsPane } from "../../src/views/PluginsPane";
import { queryWrapper } from "../helpers/queryWrapper";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({
        t: (key: string, options?: { reason?: string }) =>
            options?.reason ? `${key}: ${options.reason}` : key,
        i18n: { language: "en" },
    }),
}));

describe("PluginsPane", () => {
    afterEach(cleanup);

    it("updates the switch immediately, keeps the cards during refresh, and lets the user undo", async () => {
        applyGlobalConfig({ disabledExtensions: [] });
        const initial = {
            loaded: [{ name: "demo", version: "1", source: "external", permissions: [] }],
            disabled: [],
            failed: [],
            unauthorized: [],
            pendingRestart: {
                loadedButDisabled: [],
                disabledButEnabled: [],
                failed: [],
                configuration: [],
            },
        };
        let savedDisabled = false;
        let releaseSave!: () => void;
        let releaseRefresh!: () => void;
        const saved = new Promise<void>((resolve) => {
            releaseSave = resolve;
        });
        const refreshed = new Promise<void>((resolve) => {
            releaseRefresh = resolve;
        });
        const extensionsStatus = vi.fn(async () => {
            if (!savedDisabled) return initial;
            await refreshed;
            return {
                ...initial,
                pendingRestart: { ...initial.pendingRestart, loadedButDisabled: ["demo"] },
            };
        });
        const settingsWrite = vi.fn(async ({ global }) => {
            await saved;
            savedDisabled = global.disabledExtensions.includes("demo");
            return { global };
        });
        const restart = vi.fn(async () => {});
        render(
            <ConfigurationPluginsController
                active
                activeCwd="/a"
                restartSidecar={restart}
                client={{ extensionsStatus, settingsWrite } as unknown as TacoClient}
            />,
            queryWrapper(),
        );
        const toggle = await screen.findByRole("switch");
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        expect(screen.getByText("plugins.toggleSaving")).toBeTruthy();
        await act(async () => releaseSave());
        await waitFor(() => expect(extensionsStatus).toHaveBeenCalledTimes(2));
        expect(screen.queryByText("plugins.loading")).toBeNull();
        expect(screen.getByRole("switch")).toBe(toggle);
        expect(screen.getByText("plugins.pendingDisable")).toBeTruthy();
        const header = screen.getByRole("banner");
        expect(within(header).getByRole("button", { name: "plugins.restartNow" })).toBeTruthy();
        await act(async () => releaseRefresh());
        await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        await waitFor(() =>
            expect(within(header).queryByRole("button", { name: "plugins.restartNow" })).toBeNull(),
        );
        expect(settingsWrite).toHaveBeenLastCalledWith({ global: { disabledExtensions: [] } });
        expect(restart).not.toHaveBeenCalled();
    });

    it("shows a session activation failure on the plugin card", () => {
        render(
            <PluginsPane
                status={{
                    loaded: [
                        {
                            name: "demo",
                            version: "1",
                            source: "external",
                            permissions: [],
                            contributions: {
                                tools: [],
                                deferredTools: [],
                                tags: [],
                                skillDirs: [],
                                commandPermissionRules: [],
                                contextHooks: 0,
                                toolCallHooks: 0,
                                toolResultHooks: 0,
                                systemPrompts: 0,
                                workspaceActivators: 0,
                                sessionActivators: 1,
                            },
                        },
                    ],
                    disabled: [],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: {
                        loadedButDisabled: [],
                        disabledButEnabled: [],
                        failed: [],
                        configuration: [],
                    },
                    workspace: {
                        cwd: "/a",
                        entries: [],
                        sessionFailures: [
                            { name: "demo", sessionId: "s1", reason: "session boom" },
                        ],
                    },
                }}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={0}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        expect(screen.getByText("plugins.sessionActivationFailed")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "plugins.showRegistrations" }));
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByText("plugins.sessionFailedReason")).toBeTruthy();
        expect(within(dialog).getByText("session boom")).toBeTruthy();
    });

    it("drops a pending enable from the reasons once the toggle is undone", async () => {
        applyGlobalConfig({ disabledExtensions: ["demo"] });
        // The plugin runs disabled and is saved enabled, so it waits for a
        // restart to come back. Turning it off leaves nothing pending.
        const calls = 0;
        const pending = {
            loadedButDisabled: [] as string[],
            disabledButEnabled: ["demo"] as string[],
            failed: [] as string[],
            configuration: [] as string[],
            details: [{ name: "demo", reasons: ["enable"] }] as Array<{
                name: string;
                reasons: Array<
                    | "disable"
                    | "enable"
                    | "configuration"
                    | "npmAdded"
                    | "npmRemoved"
                    | "loadFailure"
                >;
            }>,
        };
        const client = {
            // The refresh after the write never lands, so the panel keeps the
            // optimistic state this assertion is about.
            extensionsStatus: vi.fn(async () => {
                if (calls > 1) return new Promise(() => {});
                return {
                    loaded: [],
                    disabled: ["demo"],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: pending,
                };
            }),
            settingsWrite: vi.fn(async () => ({ global: { disabledExtensions: ["demo"] } })),
        } as unknown as TacoClient;
        render(
            <ConfigurationPluginsController
                active
                activeCwd="/a"
                restartSidecar={async () => {}}
                client={client}
            />,
            queryWrapper(),
        );
        const toggle = await screen.findByRole("switch");
        fireEvent.click(toggle);
        fireEvent.click(screen.getByRole("button", { name: "plugins.pendingCount" }));
        const dialog = screen.getByRole("dialog");
        // The authoritative status still says "enable", but the optimistic
        // update must not keep claiming the plugin waits to be enabled.
        await new Promise((r) => setTimeout(r, 200));
        await waitFor(() =>
            expect(within(dialog).queryByText("plugins.restartReasonEnable")).toBeNull(),
        );
    });

    it("lists the pending changes and their reasons in a dialog", () => {
        const onRestart = vi.fn();
        render(
            <PluginsPane
                status={{
                    loaded: [],
                    disabled: [],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: {
                        loadedButDisabled: ["alpha"],
                        disabledButEnabled: [],
                        failed: [],
                        configuration: ["new-package"],
                        details: [
                            { name: "alpha", reasons: ["disable"] },
                            { name: "new-package", reasons: ["npmAdded"] },
                        ],
                    },
                }}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={2}
                restarting={false}
                onRestart={onRestart}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "plugins.pendingCount" }));
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByText("alpha")).toBeTruthy();
        expect(within(dialog).getByText("plugins.restartReasonDisable")).toBeTruthy();
        expect(within(dialog).getByText("new-package")).toBeTruthy();
        expect(within(dialog).getByText("plugins.restartReasonNpmAdded")).toBeTruthy();
        // Opening the list must not restart anything by itself.
        expect(onRestart).not.toHaveBeenCalled();
    });

    it("falls back to the pending names when the sidecar reports no reasons", () => {
        render(
            <PluginsPane
                status={{
                    loaded: [],
                    disabled: [],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: {
                        loadedButDisabled: ["alpha"],
                        disabledButEnabled: [],
                        failed: [],
                        configuration: [],
                    },
                }}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={1}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "plugins.pendingCount" }));
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByText("alpha")).toBeTruthy();
    });

    it("merges one plugin listed in two pending arrays by an older sidecar", () => {
        render(
            <PluginsPane
                status={{
                    loaded: [],
                    disabled: [],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: {
                        loadedButDisabled: ["alpha"],
                        disabledButEnabled: [],
                        failed: [],
                        configuration: ["alpha"],
                    },
                }}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={1}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "plugins.pendingCount" }));
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getAllByText("alpha")).toHaveLength(1);
        expect(within(dialog).getByText("plugins.restartReasonDisable")).toBeTruthy();
        expect(within(dialog).getByText("plugins.restartReasonConfiguration")).toBeTruthy();
    });

    it("asks before a restart that would interrupt an active task", async () => {
        const onRestart = vi.fn();
        render(
            <PluginsPane
                status={null}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={1}
                restarting={false}
                hasRunningTasks
                onRestart={onRestart}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "plugins.restartNow" }));
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByText("plugins.restartRunningTasks")).toBeTruthy();
        expect(onRestart).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "session.cancel" }));
        expect(screen.queryByRole("dialog")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "plugins.restartNow" }));
        fireEvent.click(
            within(screen.getByRole("dialog")).getByRole("button", { name: "plugins.restartNow" }),
        );
        expect(onRestart).toHaveBeenCalledTimes(1);
    });

    it("keeps a live toggle in its saved position while diagnostics refresh, without a restart prompt", async () => {
        applyGlobalConfig({ disabledExtensions: [] });
        const initial = {
            loaded: [{ name: "model-redaction", version: "1", source: "builtin", permissions: [] }],
            disabled: [],
            failed: [],
            unauthorized: [],
            runScopedToggles: ["model-redaction"],
            pendingRestart: {
                loadedButDisabled: [],
                disabledButEnabled: [],
                failed: [],
                configuration: [],
            },
        };
        let finish!: (value: unknown) => void;
        const refresh = new Promise((resolve) => {
            finish = resolve;
        });
        const extensionsStatus = vi
            .fn()
            .mockResolvedValueOnce(initial)
            .mockReturnValueOnce(refresh);
        const settingsWrite = vi.fn(async ({ global }) => ({ global }));
        render(
            <ConfigurationPluginsController
                active
                activeCwd="/a"
                restartSidecar={async () => {}}
                client={{ extensionsStatus, settingsWrite } as unknown as TacoClient}
            />,
            queryWrapper(),
        );
        const toggle = await screen.findByRole("switch");
        fireEvent.click(toggle);
        await waitFor(() => expect(extensionsStatus).toHaveBeenCalledTimes(2));
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        expect(screen.queryByRole("button", { name: "plugins.restartNow" })).toBeNull();
        await act(async () => finish({ ...initial, loaded: [], disabled: ["model-redaction"] }));
        await waitFor(() =>
            expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false"),
        );
        expect(screen.getByText("plugins.runScopedToggle")).toBeTruthy();
    });

    it("does not add a run-scoped toggle to pending restart details alongside other pending changes", async () => {
        applyGlobalConfig({ disabledExtensions: [] });
        const initial = {
            loaded: [
                { name: "model-redaction", version: "1", source: "builtin", permissions: [] },
                { name: "alpha", version: "1", source: "external", permissions: [] },
            ],
            disabled: [],
            failed: [],
            unauthorized: [],
            runScopedToggles: ["model-redaction"],
            pendingRestart: {
                loadedButDisabled: ["alpha"],
                disabledButEnabled: [],
                failed: [],
                configuration: [],
                details: [{ name: "alpha", reasons: ["disable"] }],
            },
        };
        const refresh = new Promise(() => {});
        const extensionsStatus = vi
            .fn()
            .mockResolvedValueOnce(initial)
            .mockReturnValueOnce(refresh);
        const settingsWrite = vi.fn(async ({ global }) => ({ global }));
        render(
            <ConfigurationPluginsController
                active
                activeCwd="/a"
                restartSidecar={async () => {}}
                client={{ extensionsStatus, settingsWrite } as unknown as TacoClient}
            />,
            queryWrapper(),
        );
        const switches = await screen.findAllByRole("switch");
        fireEvent.click(switches[0]);
        await waitFor(() => expect(extensionsStatus).toHaveBeenCalledTimes(2));
        fireEvent.click(screen.getByRole("button", { name: "plugins.pendingCount" }));
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByText("alpha")).toBeTruthy();
        expect(within(dialog).queryByText("model-redaction")).toBeNull();
    });

    it("restores the switch and shows an inline failure when saving fails", async () => {
        applyGlobalConfig({ disabledExtensions: ["demo"] });
        const client = {
            extensionsStatus: vi.fn(async () => ({
                loaded: [],
                disabled: ["demo"],
                failed: [],
                unauthorized: [],
            })),
            settingsWrite: vi.fn().mockRejectedValue(new Error("disk full")),
        } as unknown as TacoClient;
        render(
            <ConfigurationPluginsController
                active
                activeCwd="/a"
                client={client}
                restartSidecar={async () => {}}
            />,
            queryWrapper(),
        );
        const toggle = await screen.findByRole("switch");
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        const error = await screen.findByRole("alert");
        expect(error.closest(".pane-card")).toBe(toggle.closest(".pane-card"));
        expect(error.textContent).toContain("disk full");
        expect(toggle.getAttribute("aria-checked")).toBe("false");
    });

    it("renders responses from a sidecar without lifecycle diagnostics", () => {
        const legacy = {
            loaded: [{ name: "legacy", version: "1.0.0", source: "external", permissions: [] }],
            disabled: ["disabled"],
            failed: [{ name: "broken", reason: "import failed" }],
            unauthorized: [],
        } as unknown as ExtensionsStatusResult;
        render(
            <PluginsPane
                status={legacy}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={0}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        expect(screen.getByText("legacy")).toBeTruthy();
        expect(screen.getByText("disabled")).toBeTruthy();
        expect(screen.getByText("broken")).toBeTruthy();
    });
    it("shows only registered capabilities and reveals counts on demand", () => {
        const status: ExtensionsStatusResult = {
            loaded: [
                {
                    name: "workspace-plugin",
                    version: "1",
                    source: "builtin",
                    permissions: [],
                    contributions: {
                        tools: ["convertDocument"],
                        deferredTools: [],
                        tags: [],
                        contextHooks: 0,
                        toolCallHooks: 0,
                        toolResultHooks: 1,
                        systemPrompts: 0,
                        workspaceActivators: 1,
                        sessionActivators: 0,
                    },
                },
            ],
            disabled: [],
            disabledEntries: [],
            failed: [],
            unauthorized: [],
            pendingRestart: {
                loadedButDisabled: [],
                disabledButEnabled: [],
                failed: [],
                configuration: [],
            },
        };
        render(
            <PluginsPane
                status={status}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={0}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        expect(screen.getByText("plugins.capabilityToolResult")).toBeTruthy();
        expect(screen.queryByText("plugins.capabilityContext")).toBeNull();
        expect(screen.queryByText("convertDocument")).toBeNull();
        const toggle = screen.getByRole("button", { name: "plugins.showRegistrations" });
        expect(toggle.getAttribute("aria-haspopup")).toBe("dialog");
        fireEvent.click(toggle);
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(screen.getByText("convertDocument")).toBeTruthy();
        expect(screen.getByText("plugins.registrationScopeHint")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "plugins.closeDetails" }));
        expect(screen.queryByText("convertDocument")).toBeNull();
    });
    it("distinguishes inactive workspace hooks and shows bundled skills and command rules", () => {
        const base = {
            tools: [],
            deferredTools: [],
            tags: [],
            contextHooks: 0,
            toolCallHooks: 0,
            toolResultHooks: 0,
            systemPrompts: 0,
            workspaceActivators: 1,
            sessionActivators: 0,
        };
        const status: ExtensionsStatusResult = {
            loaded: [
                {
                    name: "office",
                    version: "1",
                    source: "builtin",
                    permissions: [],
                    contributions: { ...base, skillDirs: ["extensions/office/skills"] },
                },
            ],
            disabled: [],
            disabledEntries: [],
            failed: [],
            unauthorized: [],
            pendingRestart: {
                loadedButDisabled: [],
                disabledButEnabled: [],
                failed: [],
                configuration: [],
            },
            workspace: {
                cwd: "/a",
                entries: [
                    {
                        name: "office",
                        state: "active",
                        contributions: {
                            ...base,
                            workspaceActivators: 0,
                            commandPermissionRules: ["officecli *"],
                        },
                    },
                ],
            },
        };
        render(
            <PluginsPane
                status={status}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={0}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        expect(screen.getByText("plugins.capabilitySkills")).toBeTruthy();
        expect(screen.getByText("plugins.capabilityCommandRules")).toBeTruthy();
        expect(screen.getByText("plugins.activationActive")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "plugins.showRegistrations" }));
        expect(screen.getByText("officecli *")).toBeTruthy();
        expect(screen.getByText("extensions/office/skills")).toBeTruthy();
    });

    it("renders the plugin groups as settings sections with empty states", () => {
        render(
            <PluginsPane
                status={{
                    loaded: [],
                    disabled: [],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: {
                        loadedButDisabled: [],
                        disabledButEnabled: [],
                        failed: [],
                        configuration: [],
                    },
                }}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={0}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        expect(document.querySelector(".ui-settings-section")).not.toBeNull();
        expect(document.querySelector(".ui-empty-box")).not.toBeNull();
        expect(screen.getByText("plugins.emptyEnabled")).toBeTruthy();
    });

    it("places plugin cards directly in bare sections without a tonal tray", () => {
        render(
            <PluginsPane
                status={{
                    loaded: [
                        {
                            name: "demo",
                            version: "1",
                            source: "external",
                            permissions: [],
                            contributions: {
                                tools: [],
                                deferredTools: [],
                                tags: [],
                                skillDirs: [],
                                commandPermissionRules: [],
                                contextHooks: 0,
                                toolCallHooks: 0,
                                toolResultHooks: 0,
                                systemPrompts: 0,
                                workspaceActivators: 0,
                                sessionActivators: 0,
                            },
                        },
                    ],
                    disabled: [],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: {
                        loadedButDisabled: [],
                        disabledButEnabled: [],
                        failed: [],
                        configuration: [],
                    },
                }}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={0}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        expect(document.querySelector(".plugins-grid")).not.toBeNull();
        expect(document.querySelector(".ui-settings-section__body .plugins-grid")).toBeNull();
    });

    it("tags a plugin's permissions with the shared badge", () => {
        render(
            <PluginsPane
                status={{
                    loaded: [
                        {
                            name: "demo",
                            version: "1",
                            source: "external",
                            permissions: ["toolCall"],
                            contributions: {
                                tools: [],
                                deferredTools: [],
                                tags: [],
                                skillDirs: [],
                                commandPermissionRules: [],
                                contextHooks: 0,
                                toolCallHooks: 0,
                                toolResultHooks: 0,
                                systemPrompts: 0,
                                workspaceActivators: 0,
                                sessionActivators: 0,
                            },
                        },
                    ],
                    disabled: [],
                    disabledEntries: [],
                    failed: [],
                    unauthorized: [],
                    pendingRestart: {
                        loadedButDisabled: [],
                        disabledButEnabled: [],
                        failed: [],
                        configuration: [],
                    },
                }}
                loading={false}
                error={null}
                onToggle={() => {}}
                pendingRestartCount={0}
                restarting={false}
                onRestart={() => {}}
            />,
        );
        expect(screen.getByText("toolCall").className).toContain("ui-badge");
    });
});
