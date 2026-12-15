import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, vi } from "vitest";
import { ToolsPane } from "../../src/views/ToolsPane";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({ t: (key: string) => key, i18n: { language: "en" } })),
}));

afterEach(cleanup);

describe("ToolsPane", () => {
    it("keeps tool selection and source filtering available in the compact list", () => {
        const { container } = render(
            <ToolsPane
                error={null}
                tools={[
                    {
                        name: "read_file",
                        label: "Read file",
                        description: "Read a workspace file.",
                        category: "builtin",
                        inputSchema: { type: "object" },
                    },
                    {
                        name: "web_search",
                        label: "Web search",
                        description: "Search the web.",
                        category: "mcp",
                        loading: "deferred",
                    },
                ]}
            />,
        );

        assert.ok(container.querySelector(".tools-list > .pane-header .pane-search"));
        assert.equal(container.querySelectorAll(".tools-filter-chips").length, 3);
        assert.equal(
            container.querySelector(".tools-filter-label")?.textContent,
            "tools.filterSource",
        );
        assert.equal(container.querySelectorAll(".tools-filter .ui-select-trigger").length, 0);
        assert.ok(container.querySelector(".tools-row__desc"));
        assert.ok(container.querySelector(".tools-detail-schema--fill"));
        assert.equal(
            container.querySelector(".tools-row__desc")?.textContent,
            "Read a workspace file.",
        );

        fireEvent.click(screen.getByRole("button", { name: /Web search/ }));
        assert.ok(screen.getByRole("heading", { name: "web_search" }));
        assert.equal(
            screen.getByRole("button", { name: /Web search/ }).getAttribute("aria-current"),
            "true",
        );

        const sourceFilter = screen.getByRole("radiogroup", { name: "tools.filterSource" });
        fireEvent.keyDown(sourceFilter, { key: "ArrowRight" });
        assert.equal(
            screen
                .getByRole("radio", { name: "tools.categoryBuiltin" })
                .getAttribute("aria-checked"),
            "true",
        );
    });

    it("renders the schema in the shared code preview style", () => {
        const { container } = render(
            <ToolsPane
                error={null}
                tools={[
                    {
                        name: "read_file",
                        label: "Read file",
                        description: "Read a workspace file.",
                        category: "builtin",
                        inputSchema: { type: "object" },
                    },
                ]}
            />,
        );
        const schema = container.querySelector(".tools-detail-schema");
        assert.ok(schema);
        // Agents and Skills render their body in `ui-code-preview`; the schema
        // must not stack a second code-preview style on top of it.
        assert.ok(schema.classList.contains("ui-code-preview"));
        assert.equal(schema.classList.contains("md-code-block"), false);
    });

    it("keeps no class name on a row description that no stylesheet defines", () => {
        const { container } = render(
            <ToolsPane
                error={null}
                tools={[
                    {
                        name: "read_file",
                        label: "Read file",
                        description: "Read a workspace file.",
                        category: "builtin",
                    },
                ]}
            />,
        );
        const description = container.querySelector(".tools-row__desc");
        assert.ok(description);
        assert.equal(description.classList.contains("tools-list-item-description"), false);
    });

    it("highlights the schema through the shared highlighter, not the full grammar bundle", () => {
        const source = readFileSync("src/views/ToolsPane.tsx", "utf8");
        // `@shikijs/rehype`'s default export builds its singleton with every
        // bundled grammar (~350 lazily imported chunks). One failed dynamic
        // import then takes the whole pane down with "Importing a module
        // script failed". The schema must go through the shared highlighter.
        assert.equal(source.includes('from "@shikijs/rehype"'), false);
        assert.equal(source.includes("react-markdown"), false);
        assert.ok(source.includes("HighlightedCode"));
    });

    it("renders policy-blocked rows and dimension badges in the fixed table", () => {
        const { container } = render(
            <ToolsPane
                error={null}
                tools={[
                    {
                        name: "write",
                        label: "Write",
                        description: "Write file",
                        category: "builtin",
                        blocked: true,
                        blockedReason: "policy:fs-read-only",
                        dimensionNote: "workspace-only",
                    },
                ]}
            />,
        );
        assert.ok(container.querySelector("table.tools-table"));
        assert.ok(container.querySelector("tr.tools-row--blocked"));
        assert.ok(screen.getAllByText("configModal.toolsBlockedFsReadOnly").length >= 1);
        assert.ok(screen.getAllByText("configModal.toolsDimensionWorkspaceOnly").length >= 1);
    });

    it("uses a generic policy message for unknown blocked reasons", () => {
        render(
            <ToolsPane
                error={null}
                tools={[
                    {
                        name: "future",
                        label: "Future tool",
                        description: "Blocked by a newer policy",
                        category: "builtin",
                        blocked: true,
                        blockedReason: "policy:future-constraint",
                    },
                ]}
            />,
        );
        assert.ok(screen.getAllByText("configModal.toolsBlockedGeneric").length >= 1);
        assert.equal(screen.queryByText("configModal.toolsBlockedFsDenied"), null);
    });

    it("keeps whole-row mouse selection and native keyboard selection to one notification", async () => {
        const user = userEvent.setup({ delay: null });
        const onSelect = vi.fn();
        render(
            <ToolsPane
                error={null}
                onSelect={onSelect}
                tools={[
                    {
                        name: "read_file",
                        label: "Read file",
                        description: "Read a workspace file.",
                        category: "builtin",
                    },
                    {
                        name: "web_search",
                        label: "Web search",
                        description: "Search the web.",
                        category: "mcp",
                    },
                ]}
            />,
        );
        const webButton = screen.getByRole("button", { name: "Web search" });
        const row = webButton.closest("tr");
        assert.ok(row);
        assert.equal(row.getAttribute("role"), null);
        fireEvent.click(row.querySelector(".tools-row__badges") as Element);
        assert.ok(screen.getByRole("heading", { name: "web_search" }));
        assert.equal(onSelect.mock.calls.length, 1);

        const readButton = screen.getByRole("button", { name: "Read file" });
        readButton.focus();
        await user.keyboard("{Enter}");
        assert.ok(screen.getByRole("heading", { name: "read_file" }));
        assert.equal(onSelect.mock.calls.length, 2);
    });
});
