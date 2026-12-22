import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilesTreeView } from "../../src/components/FilesTreeView";
import * as useI18n from "../../src/i18n/useI18n";

vi.spyOn(useI18n, "useT").mockReturnValue({ t: (key: string) => key } as ReturnType<
    typeof useI18n.useT
>);
afterEach(cleanup);
const change = (
    path: string,
    kind: "added" | "modified" | "deleted" | "renamed" | "conflict",
    indexStatus = " ",
    worktreeStatus = "M",
) => ({ path, kind, indexStatus, worktreeStatus });
const entry = (relPath: string, kind: "file" | "dir" = "file") => ({
    relPath,
    name: relPath.split("/").at(-1) as string,
    kind,
    size: -1,
});
describe("Git file tree", () => {
    it("colors file statuses and aggregates parent folders with visible letters", () => {
        render(
            <FilesTreeView
                entriesByDir={
                    new Map([
                        ["", [entry("src", "dir")]],
                        [
                            "src",
                            [
                                entry("src/new.ts"),
                                entry("src/changed.ts"),
                                entry("src/renamed.ts"),
                                entry("src/conflict.ts"),
                            ],
                        ],
                    ])
                }
                expanded={new Set(["src"])}
                selectedRelPath={null}
                onSelect={vi.fn()}
                onToggleExpand={vi.fn()}
                gitChanges={[
                    change("src/new.ts", "added", "?", "?"),
                    change("src/changed.ts", "modified"),
                    change("src/renamed.ts", "renamed", "R"),
                    change("src/conflict.ts", "conflict", "U", "U"),
                ]}
            />,
        );
        expect(
            screen.getByText("new.ts").closest("[role=treeitem]")?.getAttribute("data-git-tone"),
        ).toBe("success");
        expect(
            screen
                .getByText("changed.ts")
                .closest("[role=treeitem]")
                ?.getAttribute("data-git-tone"),
        ).toBe("warning");
        expect(
            screen.getByText("src").closest("[role=treeitem]")?.getAttribute("data-git-tone"),
        ).toBe("danger");
        for (const letter of ["A", "M", "R", "U"])
            expect(screen.getAllByText(letter).length).toBeGreaterThan(0);
    });

    it("marks all-added folders with A and keeps mixed changes as M", () => {
        const props = {
            entriesByDir: new Map([["", [entry("fresh", "dir")]]]),
            expanded: new Set<string>(),
            selectedRelPath: null,
            onSelect: vi.fn(),
            onToggleExpand: vi.fn(),
        };
        const view = render(
            <FilesTreeView {...props} gitChanges={[change("fresh/new.ts", "added", "?", "?")]} />,
        );
        const folder = () => screen.getByText("fresh").closest("[role=treeitem]") as HTMLElement;
        expect(folder().textContent).toBe("freshA");
        expect(folder().getAttribute("data-git-tone")).toBe("success");

        view.rerender(
            <FilesTreeView
                {...props}
                gitChanges={[
                    change("fresh/new.ts", "added", "?", "?"),
                    change("fresh/edit.ts", "modified"),
                ]}
            />,
        );
        expect(folder().textContent).toBe("freshM");
        expect(folder().getAttribute("data-git-tone")).toBe("warning");
    });

    it("shows per-file line counts and rolls them up to folders", () => {
        render(
            <FilesTreeView
                entriesByDir={
                    new Map([
                        ["", [entry("src", "dir")]],
                        ["src", [entry("src/mod.ts"), entry("src/new.ts"), entry("src/bin.dat")]],
                    ])
                }
                expanded={new Set(["src"])}
                selectedRelPath={null}
                onSelect={vi.fn()}
                onToggleExpand={vi.fn()}
                gitChanges={[
                    { ...change("src/mod.ts", "modified"), additions: 3, deletions: 2 },
                    { ...change("src/new.ts", "added", "?", "?"), additions: 5, deletions: 0 },
                    change("src/bin.dat", "modified"),
                ]}
            />,
        );
        const folder = screen.getByText("src").closest("[role=treeitem]") as HTMLElement;
        expect(folder.textContent).toBe("src+8-2M");
        expect(folder.title).toContain("+8 -2");
        expect(folder.querySelector(".files-tree-row-add")?.textContent).toBe("+8");
        expect(folder.querySelector(".files-tree-row-del")?.textContent).toBe("-2");
        const modified = screen.getByText("mod.ts").closest("[role=treeitem]") as HTMLElement;
        expect(modified.textContent).toBe("mod.ts+3-2M");
        expect(modified.querySelector(".files-tree-row-add")?.textContent).toBe("+3");
        expect(modified.querySelector(".files-tree-row-del")?.textContent).toBe("-2");
        const added = screen.getByText("new.ts").closest("[role=treeitem]") as HTMLElement;
        expect(added.textContent).toBe("new.ts+5A");
        expect(added.querySelector(".files-tree-row-del")).toBeNull();
        const binary = screen.getByText("bin.dat").closest("[role=treeitem]") as HTMLElement;
        expect(binary.textContent).toBe("bin.datM");
    });

    it("compacts large roll-ups so a deep row keeps its name", () => {
        render(
            <FilesTreeView
                entriesByDir={
                    new Map([
                        ["", [entry("src", "dir")]],
                        ["src", [entry("src/a.ts")]],
                    ])
                }
                expanded={new Set(["src"])}
                selectedRelPath={null}
                onSelect={vi.fn()}
                onToggleExpand={vi.fn()}
                gitChanges={[
                    { ...change("src/a.ts", "modified"), additions: 1234, deletions: 12345 },
                ]}
            />,
        );
        const folder = screen.getByText("src").closest("[role=treeitem]") as HTMLElement;
        expect(folder.textContent).toBe("src+1.2k-12kM");
        // The tooltip keeps the exact numbers.
        expect(folder.title).toContain("+1234 -12345");
    });

    it("keeps one tree row in the tab order", () => {
        render(
            <FilesTreeView
                entriesByDir={
                    new Map([
                        ["", [entry("src", "dir"), entry("README.md")]],
                        ["src", [entry("src/app.ts"), entry("src/view.ts")]],
                    ])
                }
                expanded={new Set(["src"])}
                selectedRelPath={null}
                onSelect={vi.fn()}
                onToggleExpand={vi.fn()}
            />,
        );

        expect(screen.getByRole("tree").tabIndex).toBe(0);
        expect(screen.getAllByRole("treeitem").filter((row) => row.tabIndex === 0)).toHaveLength(0);
        expect(
            screen.getAllByRole("treeitem").filter((row) => row.tabIndex === -1),
        ).not.toHaveLength(0);
    });
    it("moves focus with arrows without snapping back to the first row", () => {
        const onSelect = vi.fn();
        render(
            <FilesTreeView
                entriesByDir={new Map([["", [entry("a.ts"), entry("b.ts"), entry("c.ts")]]])}
                expanded={new Set()}
                selectedRelPath={null}
                onSelect={onSelect}
                onToggleExpand={vi.fn()}
            />,
        );
        const [first, second, third] = screen.getAllByRole("treeitem");
        fireEvent.keyDown(screen.getByRole("tree"), { key: "ArrowDown" });
        expect(document.activeElement).toBe(first);
        second.focus();
        fireEvent.keyDown(second, { key: "ArrowDown" });
        expect(document.activeElement).toBe(third);
        fireEvent.keyDown(third, { key: "ArrowUp" });
        expect(document.activeElement).toBe(second);
        fireEvent.keyDown(second, { key: "Enter" });
        expect(onSelect).toHaveBeenCalledWith("b.ts");
        // Row-level Enter must not hand focus back to the tree root entry row.
        expect(document.activeElement).toBe(second);
    });
    it("synthesizes deleted files and missing ancestors without allowing preview", () => {
        const onSelect = vi.fn();
        const snapshot = new Map([["", [entry("live.ts")]]]);
        render(
            <FilesTreeView
                entriesByDir={snapshot}
                expanded={new Set(["gone", "gone/nested"])}
                selectedRelPath={null}
                onSelect={onSelect}
                onToggleExpand={vi.fn()}
                gitChanges={[change("gone/nested/deleted.ts", "deleted", "D", " ")]}
            />,
        );
        const deleted = screen.getByText("deleted.ts").closest("[role=treeitem]") as HTMLElement;
        expect(deleted.getAttribute("aria-disabled")).toBe("true");
        expect(deleted.getAttribute("data-git-tone")).toBe("danger");
        fireEvent.click(deleted);
        fireEvent.keyDown(deleted, { key: "Enter" });
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getAllByText("D").length).toBeGreaterThan(0);
        expect(snapshot.size).toBe(1);
    });
    it("marks cached deleted entries disabled and restores them when status clears", () => {
        const props = {
            entriesByDir: new Map([["", [entry("old.ts")]]]),
            expanded: new Set<string>(),
            selectedRelPath: null,
            onSelect: vi.fn(),
            onToggleExpand: vi.fn(),
        };
        const view = render(
            <FilesTreeView {...props} gitChanges={[change("old.ts", "deleted")]} />,
        );
        fireEvent.click(screen.getByText("old.ts"));
        expect(props.onSelect).not.toHaveBeenCalled();
        view.rerender(<FilesTreeView {...props} gitChanges={[]} />);
        fireEvent.keyDown(screen.getByText("old.ts").closest("[role=treeitem]") as HTMLElement, {
            key: "Enter",
        });
        expect(props.onSelect).toHaveBeenCalledWith("old.ts");
    });
});

it("ignores unknown Git states instead of creating misleading entries", () => {
    render(
        <FilesTreeView
            entriesByDir={new Map()}
            expanded={new Set()}
            selectedRelPath={null}
            onSelect={vi.fn()}
            onToggleExpand={vi.fn()}
            gitChanges={[
                {
                    path: "unknown.ts",
                    kind: "unknown",
                    indexStatus: "X",
                    worktreeStatus: "X",
                } as unknown as import("@taco-ai/protocol").GitFileChange,
            ]}
        />,
    );
    expect(screen.queryByText("unknown.ts")).toBeNull();
});

it("labels parent folders as changed rather than deleted, preserving conflicts", () => {
    const props = {
        entriesByDir: new Map(),
        expanded: new Set(["src"]),
        selectedRelPath: null,
        onSelect: vi.fn(),
        onToggleExpand: vi.fn(),
    };
    const view = render(
        <FilesTreeView {...props} gitChanges={[change("src/deleted.ts", "deleted")]} />,
    );
    const folder = screen.getByText("src").closest("[role=treeitem]") as HTMLElement;
    expect(folder.textContent).toBe("srcM");
    expect(folder.title).toContain("git.folderChanges");
    expect(folder.getAttribute("aria-label")).not.toContain("git.deleted");
    expect(screen.getByText("deleted.ts").closest("[role=treeitem]")?.textContent).toBe(
        "deleted.tsD",
    );
    view.rerender(
        <FilesTreeView {...props} gitChanges={[change("src/conflict.ts", "conflict", "U", "U")]} />,
    );
    expect(screen.getByText("src").closest("[role=treeitem]")?.textContent).toBe("srcU");
});
