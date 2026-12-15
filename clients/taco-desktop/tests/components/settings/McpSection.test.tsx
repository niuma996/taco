/**
 * McpSection — per-entry MCP config RPCs.
 *
 * Pins the current behaviour: list is a masked McpServerConfigView[];
 * toggle/delete/add/edit go through mcp.updateConfig / mcp.deleteConfig /
 * mcp.createConfig / (mcp.getConfig + mcp.updateConfig) respectively, and
 * settings.write is never used for mcpServers. Keeps two earlier behaviors:
 *   1. (Fake success) A failed config save must leave the form open and NOT
 *      trigger onRestart.
 *   2. (Disabled flag) Editing a server that is `enabled: false` must keep the
 *      flag — the server merges the patch field-wise, and the mock echoes the
 *      merged server back into the list.
 */

import type { McpServerConfig, McpServerConfigView, McpServerView } from "@taco-ai/protocol";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { McpSection } from "../../../src/components/settings/McpSection";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";
import { loadGlobalConfig } from "../../../src/lib/globalConfig";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
        i18n: { language: "en" },
    })),
}));

afterEach(() => {
    cleanup();
});

type McpUpdateConfigMock = (params: { id: string; patch: Partial<McpServerConfig> }) => Promise<{
    server: McpServerConfigView;
    requiresRestart: true;
}>;

/**
 * Mock TacoClient for McpSection. Uses `satisfies Partial<TacoClient>` so TypeScript
 * infers literal return types from the default implementations (which include
 * spread-based server objects) rather than enforcing the strict server type.
 * Callers pass overrides as direct arguments.
 */
function makeClient(...overrides: Partial<TacoClient>[]): TacoClient {
    return Object.assign(
        {
            settingsGet: () => Promise.resolve({ global: { mcpServers: [] } }),
            settingsWrite: () => Promise.resolve({ global: {} }),
            mcpListServers: () => Promise.resolve({ servers: [] }),
            mcpGetConfig: () =>
                Promise.resolve({ config: { id: "echo", transport: "stdio", command: "node" } }),
            mcpCreateConfig: () =>
                Promise.resolve({
                    server: { id: "echo", transport: "stdio" },
                    requiresRestart: true,
                }),
            mcpUpdateConfig: ({ id, patch }) =>
                Promise.resolve({
                    server: { id, transport: patch.transport ?? "stdio", ...patch },
                    requiresRestart: true,
                }),
            mcpDeleteConfig: () => Promise.resolve({ deleted: "echo", requiresRestart: true }),
        } satisfies Partial<TacoClient>,
        ...overrides,
    );
}

const ECHO_VIEW: McpServerConfigView = { id: "echo", transport: "stdio" };
const ECHO_FULL: McpServerConfig = { id: "echo", transport: "stdio", command: "node" };
const ECHO_DISABLED_FULL: McpServerConfig = {
    id: "echo",
    transport: "stdio",
    command: "node",
    enabled: false,
};

describe("McpSection", () => {
    it("edits via mcpGetConfig + mcpUpdateConfig and never calls settingsWrite for mcpServers", async () => {
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });
        const mcpGetConfig = vi.fn().mockResolvedValue({ config: ECHO_FULL });
        const mcpUpdateConfig = vi.fn<McpUpdateConfigMock>().mockResolvedValue({
            server: { id: "echo", transport: "stdio", command: "node2" } as McpServerConfigView,
            requiresRestart: true,
        });
        const onRestart = vi.fn().mockResolvedValue(undefined);

        const client = makeClient({
            settingsWrite,
            mcpGetConfig,
            mcpUpdateConfig,
            settingsGet: () => Promise.resolve({ global: { mcpServers: [ECHO_VIEW] } }),
        });
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<McpSection client={client} onRestart={onRestart} />);

        // Open Edit on the "echo" card, change the command, save.
        const editBtn = await screen.findByLabelText("settings.mcpServerEditBtn");
        await user.click(editBtn);
        const commandInput = await screen.findByPlaceholderText(/npx/);
        await user.clear(commandInput);
        await user.type(commandInput, "node2");
        await user.click(screen.getByRole("button", { name: "settings.mcpServerSave" }));

        // The full single config is fetched first, then the update patch is sent.
        await waitFor(() => {
            expect(mcpGetConfig).toHaveBeenCalledWith({ id: "echo" });
        });
        await waitFor(() => {
            expect(mcpUpdateConfig).toHaveBeenCalledWith({
                id: "echo",
                patch: expect.objectContaining({ command: "node2" }),
            });
        });
        // settingsWrite is never invoked on the edit path.
        expect(settingsWrite).not.toHaveBeenCalled();
        // Successful edit auto-restarts.
        await waitFor(() => {
            expect(onRestart).toHaveBeenCalledTimes(1);
        });
    });

    it("toggles via mcpUpdateConfig", async () => {
        const mcpUpdateConfig = vi.fn<McpUpdateConfigMock>().mockResolvedValue({
            server: { id: "echo", transport: "stdio", enabled: false },
            requiresRestart: true,
        });
        const client = makeClient({
            mcpUpdateConfig,
            settingsGet: () => Promise.resolve({ global: { mcpServers: [ECHO_VIEW] } }),
        });
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<McpSection client={client} onRestart={vi.fn().mockResolvedValue(undefined)} />);

        const toggle = await screen.findByLabelText(/mcpServerToggleEnabled/);
        await user.click(toggle);

        await waitFor(() => {
            expect(mcpUpdateConfig).toHaveBeenCalledWith({ id: "echo", patch: { enabled: false } });
        });
    });

    it("deletes via mcpDeleteConfig", async () => {
        const mcpDeleteConfig = vi
            .fn()
            .mockResolvedValue({ deleted: "echo", requiresRestart: true as const });
        const client = makeClient({
            mcpDeleteConfig,
            settingsGet: () => Promise.resolve({ global: { mcpServers: [ECHO_VIEW] } }),
        });
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<McpSection client={client} onRestart={vi.fn().mockResolvedValue(undefined)} />);

        const deleteBtn = await screen.findByLabelText("settings.mcpServerDelete");
        await user.click(deleteBtn);

        // Deleting a server is irreversible, so it goes through the shared
        // confirm dialog before mcpDeleteConfig is called.
        await user.click(
            await screen.findByRole("button", { name: "settings.mcpServerDeleteConfirm" }),
        );

        await waitFor(() => {
            expect(mcpDeleteConfig).toHaveBeenCalledWith({ id: "echo" });
        });
        // Card is gone from the list.
        await waitFor(() => {
            expect(screen.queryByLabelText("settings.mcpServerEditBtn")).toBeNull();
        });
    });

    it("keeps the form open and does not restart when the config save fails", async () => {
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });
        const onRestart = vi.fn().mockResolvedValue(undefined);
        let rejectCreate: (error: Error) => void = () => {};
        const mcpCreateConfig = vi.fn().mockImplementation(
            () =>
                new Promise<{ server: McpServerConfigView; requiresRestart: true }>(
                    (_resolve, reject) => {
                        rejectCreate = reject;
                    },
                ),
        );

        const client = makeClient({ settingsWrite, mcpCreateConfig });
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<McpSection client={client} onRestart={onRestart} />);

        await user.click(await screen.findByText("settings.mcpServerAddBtn"));
        await user.type(await screen.findByPlaceholderText(/e\.g\./), "echo");
        await user.type(screen.getByPlaceholderText(/npx/), "node");

        const saveBtn = screen.getByRole("button", { name: "settings.mcpServerSave" });
        expect((saveBtn as unknown as HTMLButtonElement).disabled).toBe(false);
        await user.click(saveBtn);

        // While the create is pending, the form's "Saving…" state must disable
        // the Save button so a double-click cannot fire a second RPC.
        const savingBtn = await screen.findByRole("button", {
            name: "settings.mcpServerSaving",
        });
        expect((savingBtn as unknown as HTMLButtonElement).disabled).toBe(true);

        // Let the rejection settle. The deferred is resolved by the test, not a
        // wall-clock timer, so the pending-state assertion above cannot race.
        rejectCreate(new Error("disk full"));
        await screen.findByText(/disk full/);

        expect(onRestart).not.toHaveBeenCalled();
        // Form must still be visible — the user can retry.
        expect(screen.queryByRole("button", { name: "settings.mcpServerSave" })).not.toBeNull();
    });

    it("preserves enabled=false across edit save", async () => {
        const mcpGetConfig = vi.fn().mockResolvedValue({ config: ECHO_DISABLED_FULL });
        const mcpUpdateConfig = vi.fn<McpUpdateConfigMock>().mockResolvedValue({
            server: {
                id: "echo",
                transport: "stdio",
                command: "node2",
                enabled: false,
            } as McpServerConfigView,
            requiresRestart: true,
        });
        const onRestart = vi.fn().mockResolvedValue(undefined);
        const settingsWrite = vi.fn().mockResolvedValue({ global: {} });

        const client = makeClient({
            settingsWrite,
            mcpGetConfig,
            mcpUpdateConfig,
            settingsGet: () =>
                Promise.resolve({
                    global: { mcpServers: [{ id: "echo", transport: "stdio", enabled: false }] },
                }),
        });
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<McpSection client={client} onRestart={onRestart} />);

        // Open the Edit form for the disabled server via its aria-label.
        const editBtn = await screen.findByLabelText("settings.mcpServerEditBtn");
        await user.click(editBtn);

        // Change the command (the only field the form exposes). Save.
        const commandInput = await screen.findByPlaceholderText(/npx/);
        await user.clear(commandInput);
        await user.type(commandInput, "node2");
        await user.click(screen.getByRole("button", { name: "settings.mcpServerSave" }));

        // The form output is sent as a field-wise patch — enabled:false is not
        // in the form, so it must not appear in the patch (the server merges,
        // keeping the disabled flag on disk).
        await waitFor(() => {
            expect(mcpUpdateConfig).toHaveBeenCalledWith({
                id: "echo",
                patch: expect.objectContaining({ command: "node2" }),
            });
        });
        const patch = mcpUpdateConfig.mock.calls[0]?.[0].patch ?? {};
        expect(patch.enabled).toBeUndefined();
        // The mock echoes the merged server (server-side merge semantics), so
        // the list still shows enabled:false after the save — the disabled
        // badge from the "echo" card must survive the edit round-trip.
        await waitFor(() => {
            expect(onRestart).toHaveBeenCalledTimes(1);
        });
        expect(screen.getByText("settings.mcpServerDisabled")).toBeTruthy();
        // No full-array settings.write ever fires.
        expect(settingsWrite).not.toHaveBeenCalled();
    });

    it("keeps the probe failure caused by its own restart out of the error banner and re-probes afterwards", async () => {
        // The sidecar is down while the restart runs. `mcp.listServers` is
        // process-scoped, so a probe that lands in that window fails — that
        // failure is the restart's own doing, not a broken MCP server.
        let sidecarDown = false;
        const probes: boolean[] = [];
        const mcpListServers = vi.fn(() => {
            probes.push(sidecarDown);
            return sidecarDown
                ? Promise.reject(new Error("client disposed"))
                : Promise.resolve({ servers: [] });
        });
        let finish!: () => void;
        const onRestart = vi.fn(() => {
            sidecarDown = true;
            return new Promise<void>((resolve) => {
                finish = () => {
                    sidecarDown = false;
                    resolve();
                };
            });
        });

        const client = makeClient({
            mcpListServers,
            settingsGet: () => Promise.resolve({ global: { mcpServers: [ECHO_VIEW] } }),
        });
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<McpSection client={client} onRestart={onRestart} />);

        // Editing a server auto-restarts.
        await user.click(await screen.findByLabelText("settings.mcpServerEditBtn"));
        const commandInput = await screen.findByPlaceholderText(/npx/);
        await user.clear(commandInput);
        await user.type(commandInput, "node2");
        await user.click(screen.getByRole("button", { name: "settings.mcpServerSave" }));
        await waitFor(() => {
            expect(onRestart).toHaveBeenCalledTimes(1);
        });

        // A probe did run against the dying sidecar — the failure the bug
        // report was about.
        await waitFor(() => {
            expect(probes.some((down) => down)).toBe(true);
        });
        // …and it must not surface as a red failure banner.
        expect(screen.queryByText(/settings.mcpServersProbeError/)).toBeNull();

        finish();
        // The list is re-probed against the restarted service, so the stale
        // banner never needs a manual 刷新状态 to clear.
        await waitFor(() => {
            expect(probes.at(-1)).toBe(false);
        });
        expect(screen.queryByText(/settings.mcpServersProbeError/)).toBeNull();
    });

    it("ignores a probe that fails after the restarted sidecar already answered", async () => {
        // The mount probe never settles on its own: it is the reply that
        // arrives *after* the post-restart probe succeeded — the ordering that
        // used to paint the list red behind an otherwise healthy result.
        let rejectStale!: (reason: Error) => void;
        let calls = 0;
        const mcpListServers = vi.fn<TacoClient["mcpListServers"]>(() => {
            calls += 1;
            if (calls === 1) {
                return new Promise<{ servers: McpServerView[] }>((_, reject) => {
                    rejectStale = reject;
                });
            }
            return Promise.resolve({
                servers: [
                    { id: "echo", transport: "stdio", status: "ok", toolCount: 1, tools: ["live"] },
                ],
            });
        });

        const client = makeClient({
            mcpListServers,
            settingsGet: () => Promise.resolve({ global: { mcpServers: [ECHO_VIEW] } }),
        });
        await loadGlobalConfig(client);
        const user = userEvent.setup({ delay: null });
        render(<McpSection client={client} onRestart={vi.fn().mockResolvedValue(undefined)} />);

        // Edit a server — this restarts the sidecar.
        await user.click(await screen.findByLabelText("settings.mcpServerEditBtn"));
        const commandInput = await screen.findByPlaceholderText(/npx/);
        await user.clear(commandInput);
        await user.type(commandInput, "node2");
        await user.click(screen.getByRole("button", { name: "settings.mcpServerSave" }));

        // The restarted sidecar answered: the card reports a live server.
        await screen.findByText(/settings.mcpServerStatusOk/);

        // Now the stale probe dies with the old sidecar — after the good one.
        await act(async () => {
            rejectStale(new Error("client disposed"));
        });

        expect(screen.queryByText(/settings.mcpServersProbeError/)).toBeNull();
        expect(screen.getByText(/settings.mcpServerStatusOk/)).toBeTruthy();
    });
});

describe("McpSection — shared primitive layout", () => {
    it("lists the servers as settings rows with the shared connection status dot", async () => {
        const client = makeClient({
            settingsGet: () => Promise.resolve({ global: { mcpServers: [ECHO_VIEW] } }),
            mcpListServers: () =>
                Promise.resolve({
                    servers: [
                        {
                            id: "echo",
                            transport: "stdio",
                            status: "ok",
                            toolCount: 2,
                            tools: ["live"],
                        },
                    ],
                }),
        });
        await loadGlobalConfig(client);
        render(<McpSection client={client} onRestart={vi.fn().mockResolvedValue(undefined)} />);

        await screen.findByText(/settings.mcpServerStatusOk/);
        expect(document.querySelector(".ui-settings-section")).not.toBeNull();
        const status = document.querySelector(".ui-status");
        expect(status?.getAttribute("data-tone")).toBe("ok");
        // The transport reads as a badge, not a hand-rolled tag.
        expect(document.querySelector(".ui-badge")).not.toBeNull();
    });

    it("shows an empty state when no server is configured", async () => {
        const client = makeClient({
            settingsGet: () => Promise.resolve({ global: { mcpServers: [] } }),
        });
        await loadGlobalConfig(client);
        render(<McpSection client={client} onRestart={vi.fn().mockResolvedValue(undefined)} />);

        expect(document.querySelector(".ui-empty-box")).not.toBeNull();
        expect(screen.getByText("settings.mcpServersEmpty")).toBeTruthy();
    });

    it("offers the restart-to-apply action inline under the server list", async () => {
        const client = makeClient({
            settingsGet: () => Promise.resolve({ global: { mcpServers: [ECHO_VIEW] } }),
        });
        await loadGlobalConfig(client);
        render(<McpSection client={client} onRestart={vi.fn().mockResolvedValue(undefined)} />);

        expect(document.querySelector(".ui-restart-notice")).not.toBeNull();
        expect(
            screen.getByRole("button", { name: "settings.mcpServersApplyAndRestart" }),
        ).toBeTruthy();
    });
});
