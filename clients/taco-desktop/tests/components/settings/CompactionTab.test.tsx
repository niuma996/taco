/**
 * CompactionTab — the automatic-compaction section.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompactionTab } from "../../../src/components/settings/CompactionTab";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";
import { applyGlobalConfig } from "../../../src/lib/globalConfig.ts";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

function renderTab(compaction?: Record<string, unknown>) {
    applyGlobalConfig({ compaction } as never);
    const client = {
        settingsWrite: vi.fn(async ({ global }: { global: unknown }) => ({ global })),
    } as unknown as TacoClient;
    return render(<CompactionTab client={client} />);
}

describe("CompactionTab", () => {
    it("puts the compaction controls in a settings section", () => {
        const { container } = renderTab({ enabled: true, threshold: 0.8 });

        const section = container.querySelector(".ui-settings-section");
        expect(section).toBeTruthy();
        expect(section?.textContent).toContain("settings.compactionTitle");
    });

    it("keeps the enable switch and the threshold slider", () => {
        renderTab({ enabled: true, threshold: 0.8 });

        expect(screen.getByRole("switch", { name: "settings.compactionEnabled" })).toBeTruthy();
        expect(screen.getByRole("slider", { name: "settings.compactionThreshold" })).toBeTruthy();
    });
});
