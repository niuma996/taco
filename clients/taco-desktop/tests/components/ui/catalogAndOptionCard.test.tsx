import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OptionCardGroup } from "../../../src/components/ui/OptionCardGroup";

describe("CatalogStyles", () => {
    const stylesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/styles");
    const readStyle = (name: string) => readFileSync(resolve(stylesDir, name), "utf8");
    const ruleBody = (css: string, selector: string): string => {
        const at = css.indexOf(selector);
        if (at < 0) return "";
        const open = css.indexOf("{", at);
        return css.slice(open + 1, css.indexOf("}", open));
    };

    describe("Phase 5A shared style contracts", () => {
        it("keeps catalog primitives in the shared UI layer with design tokens", () => {
            const ui = readStyle("ui.css");
            const shared = readStyle("paneShared.css");
            const tools = readStyle("toolsPane.css");
            const theme = readStyle("theme.css");

            expect(ruleBody(ui, ".ui-list-row")).toMatch(/padding:\s*var\(--list-row-padding\)/);
            expect(ruleBody(ui, ".ui-detail-card")).toMatch(
                /padding:\s*var\(--detail-card-padding\)/,
            );
            expect(ruleBody(ui, ".ui-detail-kv")).toMatch(
                /grid-template-columns:\s*var\(--detail-kv-key-width\) minmax\(0, 1fr\)/,
            );
            expect(ruleBody(ui, ".ui-code-preview")).toMatch(
                /padding:\s*var\(--code-preview-padding\)/,
            );
            expect(ruleBody(tools, ".tools-table")).toMatch(
                /border-spacing:\s*0 var\(--data-table-row-gap\)/,
            );
            expect(ruleBody(tools, ".tools-row td")).toMatch(
                /padding:\s*var\(--data-table-row-padding\)/,
            );
            expect(theme).toContain("--detail-kv-key-width: 88px");
            expect(shared).not.toContain(".list-row {");
            expect(shared).not.toContain(".detail-card {");
            expect(shared).not.toContain(".detail-kv {");
            expect(shared).not.toContain(".code-preview {");
        });

        it("leaves PaneSearch with one focus ring on the actual SearchInput", () => {
            const shared = readStyle("paneShared.css");
            expect(shared).not.toContain(".pane-search.open:focus-within");
            expect(shared).not.toContain(".pane-search-input:focus-visible");
            expect(ruleBody(shared, ".pane-search-input {")).toMatch(/background:\s*transparent/);
        });
    });
});

describe("OptionCardGroup", () => {
    afterEach(cleanup);

    const items = [
        { value: "a", label: "Alpha", icon: <span>A</span> },
        { value: "b", label: "Beta", icon: <span>B</span>, description: "Second" },
        { value: "c", label: "Gamma", icon: <span>C</span> },
    ] as const;

    function renderGroup(overrides: { disabled?: boolean } = {}) {
        const onValueChange = vi.fn();
        render(
            <OptionCardGroup
                label="Choice"
                value="a"
                items={items}
                onValueChange={onValueChange}
                {...overrides}
            />,
        );
        return onValueChange;
    }

    describe("OptionCardGroup", () => {
        it("selects on click and exposes radio state", async () => {
            const onValueChange = renderGroup();
            expect(screen.getByRole("radio", { name: "Alpha" }).getAttribute("aria-checked")).toBe(
                "true",
            );
            await userEvent
                .setup({ delay: null })
                .click(screen.getByRole("radio", { name: /Beta/ }));
            expect(onValueChange).toHaveBeenCalledWith("b");
        });

        it("moves focus and selection with arrows, Home, and End", async () => {
            const onValueChange = renderGroup();
            const user = userEvent.setup({ delay: null });
            const alpha = screen.getByRole("radio", { name: "Alpha" });
            alpha.focus();
            await user.keyboard("{ArrowLeft}");
            expect(onValueChange).toHaveBeenLastCalledWith("c");
            expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Gamma" }));
            await user.keyboard("{Home}");
            expect(onValueChange).toHaveBeenLastCalledWith("a");
            await user.keyboard("{End}");
            expect(onValueChange).toHaveBeenLastCalledWith("c");
        });

        it("does not change while disabled", async () => {
            const onValueChange = renderGroup({ disabled: true });
            const radio = screen.getByRole("radio", { name: "Alpha" });
            expect((radio as HTMLButtonElement).disabled).toBe(true);
            await userEvent.setup({ delay: null }).click(radio);
            expect(onValueChange).not.toHaveBeenCalled();
        });
    });
});
