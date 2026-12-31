import { strict as assert } from "node:assert";
/**
 * FilesDrawer integration test.
 *
 * Covers: open drawer → loads root entries; click directory → expands;
 * click file → preview popup opens with highlighted content. Uses vitest.
 * Mocks @tauri-apps/plugin-fs (+ stat size gate), @tauri-apps/plugin-opener,
 * and shiki (echoes code unhighlighted so token spans don't split assertions).
 */
import { invoke } from "@tauri-apps/api/core";
import { readFile, readTextFile } from "@tauri-apps/plugin-fs";
import { openUrl } from "@tauri-apps/plugin-opener";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FilesDrawer } from "../../src/components/FilesDrawer";
import * as useI18n from "../../src/i18n/useI18n";
import { queryWrapper } from "../helpers/queryWrapper";

// Mock @tauri-apps/plugin-fs
// The createFsClient wrapper normalises (cwd, rel) → absolute path via resolveFsPath,
// so we match on absolute paths.  cwd is "/proj" in this test.
vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
    readDir: vi.fn(async (abs: string) => {
        if (abs === "/proj") {
            return [
                { name: "src", isDirectory: true },
                { name: "README.md", isDirectory: false },
            ];
        }
        if (abs === "/proj/src") {
            return [{ name: "index.ts", isDirectory: false }];
        }
        if (abs === "/assoc") {
            return [{ name: "notes.md", isDirectory: false }];
        }
        if (abs === "/home/user/.taco/workspace") {
            return [
                { name: "回复内容.PDF", isDirectory: false },
                { name: "archive.zip", isDirectory: false },
                { name: "report.custom", isDirectory: false },
                { name: "large.md", isDirectory: false },
            ];
        }
        return [];
    }),
    readTextFile: vi.fn(async (abs: string) => {
        if (abs.endsWith("README.md")) return "Hello\nWorld";
        if (abs.endsWith("index.ts")) return "console.log('x')";
        throw new Error("not found");
    }),
    stat: vi.fn(async (abs: string) => ({ size: abs.endsWith("/large.md") ? 1024 * 1024 : 100 })),
    readFile: vi.fn(async () => new Uint8Array()),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
    revealItemInDir: vi.fn(async () => {}),
    openUrl: vi.fn(async () => {}),
}));

// Echo the source wrapped in a .shiki pre — the test then asserts on visible
// text without depending on token-level span splits.
vi.mock("../../src/lib/shikiHighlighter", () => ({
    highlightCodeToHtml: vi.fn(
        async (code: string) => `<pre class="shiki"><code>${code}</code></pre>`,
    ),
}));

// Mock useT
// useT() returns the raw { t: (key) => key } object from react-i18next.
// Mocking the module-level function (not the namespace) is the reliable approach.
vi.spyOn(useI18n, "useT").mockReturnValue({
    t: (key: string) => key,
} as unknown as ReturnType<typeof useI18n.useT>);

describe("FilesDrawer integration", () => {
    it("opens, loads root, expands a directory, selects a file", async () => {
        render(<FilesDrawer open={true} activeCwd="/proj" onClose={() => {}} />);

        // 1. root list loaded
        await waitFor(() => {
            assert.ok(screen.getByText("README.md"));
            assert.ok(screen.getByText("src"));
        });

        const user = userEvent.setup({ delay: null });

        // 2. expand src directory
        await user.click(screen.getByText("src"));
        await waitFor(() => {
            assert.ok(screen.getByText("index.ts"));
        });

        // 3. select index.ts → preview popup opens with the file content
        await user.click(screen.getByText("index.ts"));
        await waitFor(() => {
            assert.ok(screen.getByText("console.log('x')"));
        });
    });
    it.each([
        ["回复内容.PDF", "%E5%9B%9E%E5%A4%8D%E5%86%85%E5%AE%B9.PDF", "files.pdfPreviewUnavailable"],
        ["archive.zip", "archive.zip", "files.binaryFile"],
        ["report.custom", "report.custom", "files.unsupported"],
        ["large.md", "large.md", "files.tooLarge"],
    ])(
        "opens %s from a hidden workspace only on click, without reading it",
        async (name, encoded, hint) => {
            render(
                <FilesDrawer
                    open={true}
                    activeCwd="/home/user/.taco/workspace"
                    onClose={() => {}}
                />,
            );
            const user = userEvent.setup({ delay: null });

            await user.click(await screen.findByText(name));
            expect(openUrl).not.toHaveBeenCalled();
            expect(await screen.findByText(hint)).toBeTruthy();
            expect(screen.getByRole("button", { name: "files.revealInFolder" })).toBeTruthy();
            await user.click(screen.getByRole("button", { name: "files.openInDefaultApp" }));

            expect(openUrl).toHaveBeenCalledExactlyOnceWith(
                `file:///home/user/.taco/workspace/${encoded}`,
            );
            expect(readTextFile).not.toHaveBeenCalled();
            expect(readFile).not.toHaveBeenCalled();
        },
    );

    it("shows a recoverable error if the system cannot open the file", async () => {
        vi.mocked(openUrl).mockRejectedValueOnce(new Error("No default app"));
        render(
            <FilesDrawer open={true} activeCwd="/home/user/.taco/workspace" onClose={() => {}} />,
        );
        const user = userEvent.setup({ delay: null });

        await user.click(await screen.findByText("archive.zip"));
        const open = screen.getByRole("button", { name: "files.openInDefaultApp" });
        await user.click(open);

        expect((await screen.findByRole("alert")).textContent).toBe("files.openFailed");
        expect(screen.getByRole("button", { name: "files.revealInFolder" })).toBeTruthy();
        await user.click(open);
        expect(screen.queryByRole("alert")).toBeNull();
    });
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});
describe("FilesDrawer Git integration", () => {
    it("merges polled deleted files without reading them for preview", async () => {
        const client = {
            gitInspect: vi.fn().mockResolvedValue({
                status: "repository",
                repository: {
                    checkoutRoot: "/proj",
                    gitDir: "/proj/.git",
                    commonDir: "/proj/.git",
                    branch: "main",
                    headOid: null,
                    isBare: false,
                },
                changes: [
                    {
                        path: "src/deleted.ts",
                        kind: "deleted",
                        indexStatus: "D",
                        worktreeStatus: " ",
                    },
                ],
            }),
            gitInit: vi.fn(),
            workspaceAssociationsGet: vi.fn().mockResolvedValue({ entries: [] }),
        };
        const { wrapper } = queryWrapper();
        render(<FilesDrawer client={client} open activeCwd="/proj" onClose={() => {}} />, {
            wrapper,
        });
        await waitFor(() =>
            expect(client.gitInspect).toHaveBeenCalledWith({
                workspace: "/proj",
                includeStats: true,
            }),
        );
        const user = userEvent.setup({ delay: null });
        await user.click(await screen.findByText("src"));
        const row = (await screen.findByText("deleted.ts")).closest(
            "[role=treeitem]",
        ) as HTMLElement;
        expect(row.getAttribute("aria-disabled")).toBe("true");
        await user.click(row);
        expect(screen.queryByRole("dialog")).toBeNull();
    });
});

it("expands a fully deleted directory without attempting a filesystem read", async () => {
    const { readDir } = await import("@tauri-apps/plugin-fs");
    const client = {
        gitInspect: vi.fn().mockResolvedValue({
            status: "repository",
            repository: {
                checkoutRoot: "/proj",
                gitDir: "/proj/.git",
                commonDir: "/proj/.git",
                branch: "main",
                headOid: null,
                isBare: false,
            },
            changes: [
                {
                    path: "gone/deleted.ts",
                    kind: "deleted",
                    indexStatus: "D",
                    worktreeStatus: " ",
                },
            ],
        }),
        gitInit: vi.fn(),
        workspaceAssociationsGet: vi.fn().mockResolvedValue({ entries: [] }),
    };
    render(<FilesDrawer client={client} open activeCwd="/proj" onClose={() => {}} />, {
        wrapper: queryWrapper().wrapper,
    });
    await userEvent.setup({ delay: null }).click(await screen.findByText("gone"));
    expect(await screen.findByText("deleted.ts")).toBeTruthy();
    expect(readDir).not.toHaveBeenCalledWith("/proj/gone");
});

it("refreshes the filesystem snapshot on demand", async () => {
    const { readDir } = await import("@tauri-apps/plugin-fs");
    render(<FilesDrawer open activeCwd="/proj" onClose={() => {}} />);
    await screen.findByText("README.md");
    const before = vi.mocked(readDir).mock.calls.length;
    await userEvent
        .setup({ delay: null })
        .click(screen.getByRole("button", { name: "git.refreshFiles" }));
    await waitFor(() => expect(vi.mocked(readDir).mock.calls.length).toBeGreaterThan(before));
});

it("reads an existing directory even when its only changed file was deleted", async () => {
    const client = {
        gitInspect: vi.fn().mockResolvedValue({
            status: "repository",
            repository: {
                checkoutRoot: "/proj",
                gitDir: "/proj/.git",
                commonDir: "/proj/.git",
                branch: "main",
                headOid: null,
                isBare: false,
            },
            changes: [
                { path: "src/deleted.ts", kind: "deleted", indexStatus: "D", worktreeStatus: " " },
            ],
        }),
        gitInit: vi.fn(),
        workspaceAssociationsGet: vi.fn().mockResolvedValue({ entries: [] }),
    };
    render(<FilesDrawer client={client} open activeCwd="/proj" onClose={() => {}} />, {
        wrapper: queryWrapper().wrapper,
    });
    await screen.findByText("README.md");
    await waitFor(() => expect(client.gitInspect).toHaveBeenCalled());
    await userEvent.setup({ delay: null }).click(screen.getByText("src"));
    expect(await screen.findByText("index.ts")).toBeTruthy();
    expect(await screen.findByText("deleted.ts")).toBeTruthy();
});

it("switches between the workspace root and an associated directory tree", async () => {
    const { readDir } = await import("@tauri-apps/plugin-fs");
    const client = {
        gitInspect: vi.fn().mockResolvedValue({ status: "not_repository" }),
        gitInit: vi.fn(),
        workspaceAssociationsGet: vi.fn().mockResolvedValue({
            entries: [{ path: "/assoc" }],
        }),
    };
    render(<FilesDrawer client={client} open activeCwd="/proj" onClose={() => {}} />, {
        wrapper: queryWrapper().wrapper,
    });
    await screen.findByText("README.md");
    const trigger = await screen.findByRole("button", { name: /files\.switchRoot/ });
    expect(trigger.textContent).toBe("proj");
    const user = userEvent.setup({ delay: null });
    await user.click(trigger);
    await user.click(await screen.findByText("assoc"));

    await waitFor(() => expect(screen.getByText("notes.md")).toBeTruthy());
    expect(readDir).toHaveBeenCalledWith("/assoc");
    expect(invoke).toHaveBeenCalledWith("set_fs_scope", { path: "/assoc" });
    await waitFor(() =>
        expect(client.gitInspect).toHaveBeenCalledWith({
            workspace: "/assoc",
            includeStats: true,
        }),
    );
    expect(screen.queryByText("README.md")).toBeNull();
    expect(trigger.textContent).toBe("assoc");
});

it("stays on the current root when the directory grant fails", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("allow_directory failed");
    const client = {
        gitInspect: vi.fn().mockResolvedValue({ status: "not_repository" }),
        gitInit: vi.fn(),
        workspaceAssociationsGet: vi.fn().mockResolvedValue({
            entries: [{ path: "/assoc" }],
        }),
    };
    render(<FilesDrawer client={client} open activeCwd="/proj" onClose={() => {}} />, {
        wrapper: queryWrapper().wrapper,
    });
    await screen.findByText("README.md");
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole("button", { name: /files\.switchRoot/ }));
    await user.click(await screen.findByText("assoc"));

    expect((await screen.findByRole("alert")).textContent).toBe("files.grantFailed");
    expect(screen.getByText("README.md")).toBeTruthy();
    expect(screen.queryByText("notes.md")).toBeNull();
});

it("disambiguates colliding workspace and associated root names in the switcher", async () => {
    const client = {
        gitInspect: vi.fn().mockResolvedValue({ status: "not_repository" }),
        gitInit: vi.fn(),
        workspaceAssociationsGet: vi.fn().mockResolvedValue({
            entries: [{ path: "/Users/alice/personal/web" }],
        }),
    };
    render(
        <FilesDrawer client={client} open activeCwd="/Users/alice/work/web" onClose={() => {}} />,
        { wrapper: queryWrapper().wrapper },
    );
    const trigger = await screen.findByRole("button", { name: /files\.switchRoot/ });
    expect(trigger.textContent).toBe("work/web");
    const user = userEvent.setup({ delay: null });
    await user.click(trigger);
    expect(await screen.findByRole("menuitemradio", { name: /personal\/web/ })).toBeTruthy();
});

it("ignores stale set_fs_scope resolution when switching roots rapidly", async () => {
    let resolveSlow!: () => void;
    const slowGrant = new Promise<void>((resolve) => {
        resolveSlow = resolve;
    });
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === "set_fs_scope" && (args as { path?: string })?.path === "/assoc") {
            await slowGrant;
        }
        return undefined;
    });
    const client = {
        gitInspect: vi.fn().mockResolvedValue({ status: "not_repository" }),
        gitInit: vi.fn(),
        workspaceAssociationsGet: vi.fn().mockResolvedValue({
            entries: [{ path: "/assoc" }, { path: "/assoc-b" }],
        }),
    };
    const { rerender } = render(
        <FilesDrawer client={client} open activeCwd="/proj" onClose={() => {}} />,
        { wrapper: queryWrapper().wrapper },
    );
    await screen.findByText("README.md");
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole("button", { name: /files\.switchRoot/ }));
    await user.click(await screen.findByText("assoc"));

    // Switch activeCwd while the first set_fs_scope is still in flight.
    rerender(<FilesDrawer client={client} open activeCwd="/proj-b" onClose={() => {}} />);
    await waitFor(() => {
        const trigger = screen.getByRole("button", { name: /files\.switchRoot/ });
        expect(trigger.textContent).toBe("proj-b");
    });

    resolveSlow();
    await new Promise((r) => setTimeout(r, 20));
    const trigger = screen.getByRole("button", { name: /files\.switchRoot/ });
    expect(trigger.textContent).toBe("proj-b");
});
