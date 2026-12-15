/**
 * ContextTab — the boundary between project instruction files and memory, and
 * the file switch that picks which instruction file is being configured.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextTab } from "../../../src/components/settings/ContextTab";
import en from "../../../src/i18n/locales/en.json";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";
import { applyGlobalConfig } from "../../../src/lib/globalConfig.ts";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

function renderTab(instructions?: Record<string, unknown>) {
    applyGlobalConfig({ instructions } as never);
    const settingsWrite = vi.fn(async ({ global }: { global: unknown }) => ({ global }));
    const client = { settingsWrite } as unknown as TacoClient;
    const view = render(<ContextTab client={client} />);
    return { ...view, settingsWrite };
}

describe("ContextTab", () => {
    it("separates project instruction files from MEMORY.md in a header callout", () => {
        renderTab();
        const callout = screen.getByRole("note");
        expect(callout.textContent).toContain("settings.contextBoundary");
        // The copy itself has to name both kinds of file, otherwise the
        // boundary the callout announces is not stated.
        expect(en.settings.contextBoundary).toContain("MEMORY.md");
        expect(en.settings.contextBoundary).toContain("CLAUDE.md");
    });

    it("switches between the instruction files with a segmented control", async () => {
        const user = userEvent.setup({ delay: null });
        renderTab();

        const group = screen.getByRole("radiogroup", { name: "settings.contextFilesLegend" });
        expect(group).toBeTruthy();

        // Every instruction file is one segment.
        for (const file of ["CLAUDE.md", "AGENTS.md", "DESIGN.md"]) {
            expect(screen.getByRole("radio", { name: new RegExp(file) })).toBeTruthy();
        }

        await user.click(screen.getByRole("radio", { name: /AGENTS\.md/ }));

        // The switch under the segment belongs to the selected file.
        expect(screen.getByRole("switch", { name: "AGENTS.md" })).toBeTruthy();
        expect(screen.queryByRole("switch", { name: "CLAUDE.md" })).toBeNull();
    });

    it("shows which files are currently injected", () => {
        renderTab({ enabled: true, files: { claudeMd: true, agentsMd: false, designMd: false } });
        const claude = screen.getByRole("radio", { name: /CLAUDE\.md/ });
        const agents = screen.getByRole("radio", { name: /AGENTS\.md/ });
        expect(claude.textContent).toContain("settings.contextFileEnabled");
        expect(agents.textContent).toContain("settings.contextFileDisabled");
    });

    it("writes the file toggle through settings.write", async () => {
        const user = userEvent.setup({ delay: null });
        const { settingsWrite } = renderTab({
            enabled: true,
            files: { claudeMd: true, agentsMd: false, designMd: false },
        });

        await user.click(screen.getByRole("switch", { name: "CLAUDE.md" }));

        await waitFor(() =>
            expect(settingsWrite).toHaveBeenCalledWith({
                global: {
                    instructions: {
                        enabled: true,
                        files: { claudeMd: false, agentsMd: false, designMd: false },
                        inheritToSubagents: true,
                    },
                },
            }),
        );
    });
});
