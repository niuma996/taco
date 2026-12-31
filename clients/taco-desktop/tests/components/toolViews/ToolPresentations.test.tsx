import { strict as assert } from "node:assert";
import { type ArtifactSummary, ErrorCodes } from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, vi } from "vitest";

import { ToolCardShell } from "../../../src/components/ToolCardShell";
import "../../../src/components/toolViews/index.ts";
import { ArtifactViewContext } from "../../../src/hooks/useArtifactViewContext";
import type { UiToolCall } from "../../../src/lib/chat/chatUtils";

vi.mock("../../../src/i18n/useI18n", () => ({
    useT: () => ({
        t: (key: string, opts?: Record<string, unknown>) =>
            opts ? `${key}(${Object.values(opts).join("|")})` : key,
    }),
}));

vi.mock("@tauri-apps/api/core", () => ({
    convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: vi.fn() }));
vi.mock("../../../src/lib/shikiHighlighter", () => ({
    highlightCodeToHtml: vi.fn(
        async (code: string) => `<pre class="shiki"><code>${code}</code></pre>`,
    ),
}));

const artifact: ArtifactSummary = {
    version: 1,
    id: "a".repeat(64),
    kind: "file",
    name: "report.md",
    title: "Report",
    mimeType: "text/markdown",
    size: 128,
    entryCount: 0,
};

function call(overrides: Partial<UiToolCall> = {}): UiToolCall {
    return { id: "t1", name: "publishArtifact", args: {}, status: "ok", ...overrides };
}

afterEach(cleanup);

describe("ToolCardShell frameless presentation", () => {
    it("renders the artifact body directly without the outer tonal card or card head", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    args: { path: "out/report.md" },
                    details: { artifact },
                    resultText: "Published file: report.md",
                })}
            />,
        );

        assert.ok(container.querySelector(".tool-presentation-frameless"));
        assert.equal(container.querySelector(".tool-card"), null);
        assert.equal(container.querySelector(".tool-card-head"), null);
        assert.ok(container.querySelector(".artifact-card"));
    });

    it("puts the tool name and inspect toggle in a pinned hover bar and opens details below it without moving the button", async () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    args: { path: "out/report.md", extra: 1 },
                    details: { artifact },
                    resultText: "Published file: report.md",
                })}
            />,
        );

        const bar = container.querySelector(".tool-hover-bar") as HTMLElement;
        assert.ok(bar, "hover bar exists inside the frameless container");
        assert.equal(bar.textContent?.includes("publishArtifact"), true);

        // Accessible name comes from the visible tool name (Label in Name), not
        // a generic "details" label that would be identical across cards.
        const toggle = screen.getByRole("button", { name: "publishArtifact" });
        assert.equal(toggle, bar, "the whole hover bar is the details toggle button");
        assert.equal(toggle.getAttribute("aria-expanded"), "false");
        assert.equal(container.querySelector(".tool-details-panel"), null);

        await userEvent.click(bar.querySelector(".tool-hover-bar-name") as HTMLElement);

        assert.equal(toggle.getAttribute("aria-expanded"), "true");
        assert.ok(bar.classList.contains("tool-hover-bar--pinned"));
        const stage = container.querySelector(".tool-frameless-stage") as HTMLElement;
        const panel = container.querySelector(".tool-details-panel") as HTMLElement;
        assert.ok(panel);
        // Panel must render after the stage (which owns the bar's position),
        // never before <Body/> where opening pushes the bottom bar down and
        // scrolls the panel out of view.
        assert.equal(stage.parentElement, panel.parentElement);
        assert.equal(stage.nextElementSibling, panel);
        assert.ok(stage.contains(bar) && stage.contains(container.querySelector(".artifact-card")));
        assert.ok(panel.textContent?.includes('"extra": 1'));
        assert.ok(panel.textContent?.includes("Published file: report.md"));

        await userEvent.click(toggle);
        assert.equal(container.querySelector(".tool-details-panel"), null);
        assert.equal(bar.classList.contains("tool-hover-bar--pinned"), false);
    });

    it("keeps caller permission children below the artifact body", () => {
        const { container } = render(
            <ToolCardShell tool={call({ details: { artifact } })}>
                <div className="permission-slot">approve</div>
            </ToolCardShell>,
        );

        const root = container.querySelector(".tool-presentation-frameless") as HTMLElement;
        assert.equal(root.lastElementChild?.classList.contains("permission-slot"), true);
    });

    it("shows a visible running status line with optional input inspection while running", async () => {
        const { container } = render(
            <ToolCardShell tool={call({ status: "running", args: { path: "out/report.md" } })} />,
        );

        const root = container.querySelector(".tool-presentation-frameless") as HTMLElement;
        assert.equal(root.getAttribute("aria-busy"), "true");
        assert.ok(container.querySelector(".tool-frameless-status"));
        assert.ok(container.querySelector(".tool-card-icon .spin"));
        assert.equal(container.querySelector(".artifact-card"), null);
        assert.ok(screen.getByText("publishArtifact"));

        await userEvent.click(screen.getByRole("button", { name: "activity.toolDetails" }));
        assert.ok(
            container.querySelector(".tool-details-panel")?.textContent?.includes("report.md"),
        );
    });

    it("renders hard errors in a persistent compact error row and expands the full error on demand", async () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    status: "error",
                    args: { path: "secret.md" },
                    resultText: "Only the main session can publish artifacts.\nsecond detail line",
                })}
            />,
        );

        const alert = screen.getByRole("alert");
        assert.equal(
            alert.textContent?.includes("Only the main session can publish artifacts."),
            true,
        );
        assert.equal(alert.textContent?.includes("second detail line"), false);
        assert.equal(alert.querySelector("button"), null);
        assert.equal(alert.closest(".tool-hover-bar"), null);
        assert.equal(container.querySelector(".tool-card-icon .spin"), null);
        assert.equal(container.querySelector(".artifact-card"), null);
        assert.equal(container.querySelector(".tool-details-panel"), null);

        await userEvent.click(screen.getByRole("button", { name: "activity.toolDetails" }));
        assert.ok(
            container
                .querySelector(".tool-details-panel")
                ?.textContent?.includes("second detail line"),
        );
    });

    it("explains orphaned errors that carry no result text", () => {
        render(<ToolCardShell tool={call({ status: "error", resultText: "" })} />);
        assert.ok(screen.getByRole("alert").textContent?.includes("activity.toolInterrupted"));
    });

    it("surfaces an expired inline snapshot on the artifact itself instead of failing silently", async () => {
        const artifactInspect = vi.fn(async () => {
            throw new RpcRemoteError(ErrorCodes.NotFound, "gone");
        });
        const { container } = render(
            <ArtifactViewContext.Provider
                value={{
                    cwd: "/workspace",
                    sid: "session",
                    client: {
                        artifactInspect,
                        artifactRead: vi.fn(),
                        getServerCapabilities: () => undefined,
                    },
                }}
            >
                <ToolCardShell
                    tool={call({
                        args: { path: "out/report.md" },
                        details: { artifact },
                    })}
                />
            </ArtifactViewContext.Provider>,
        );

        await waitFor(() =>
            assert.ok(
                container
                    .querySelector(".artifact-inline-state")
                    ?.textContent?.includes("artifact.expired"),
            ),
        );
        assert.ok(screen.getByRole("button", { name: "artifact.expand" }));
        assert.equal(
            container.querySelector(".artifact-card")?.hasAttribute("data-frameless-overlay"),
            false,
        );
    });

    it("marks the artifact card as an overlay surface only when an inline preview is rendered", async () => {
        const imageArtifact: ArtifactSummary = {
            ...artifact,
            name: "plot.png",
            title: "Plot",
            mimeType: "image/png",
        };
        const artifactInspect = vi.fn(async () => ({
            artifact: imageArtifact,
            delivery: "confirmed" as const,
            localEntryPath: "/workspace/out/plot.png",
            preview: { kind: "image" as const, mimeType: "image/png", data: "Zm9v" },
        }));
        const { container } = render(
            <ArtifactViewContext.Provider
                value={{
                    cwd: "/workspace",
                    sid: "session",
                    client: {
                        artifactInspect,
                        artifactRead: vi.fn(),
                        getServerCapabilities: () => undefined,
                    },
                }}
            >
                <ToolCardShell
                    tool={call({
                        args: { path: "out/plot.png" },
                        details: { artifact: imageArtifact },
                    })}
                />
            </ArtifactViewContext.Provider>,
        );

        await waitFor(() =>
            assert.equal(
                container.querySelector(".artifact-card")?.getAttribute("data-frameless-overlay"),
                "true",
            ),
        );
    });
});

describe("ToolCardShell inline presentation (addTools)", () => {
    function addToolsCall(details: Record<string, unknown>, overrides: Partial<UiToolCall> = {}) {
        return call({
            name: "addTools",
            args: { toolNames: "pdfMerge, configGet" },
            details,
            resultText: "result text",
            ...overrides,
        });
    }

    it("renders loaded tools as one plain text line with a trailing inspect button", async () => {
        const { container } = render(
            <ToolCardShell
                tool={addToolsCall({
                    added: ["pdfMerge", "configGet"],
                    skipped: [],
                    unknown: [],
                    failed: [],
                    blocked: [],
                })}
            />,
        );

        assert.ok(container.querySelector(".tool-presentation-inline"));
        assert.equal(container.querySelector(".tool-card-head"), null);
        assert.equal(container.querySelector(".tool-card-icon .spin"), null);
        assert.equal(
            container.querySelector(".tool-inline-content")?.textContent,
            "activity.addToolsLoaded(pdfMerge, configGet)",
        );
        assert.equal(screen.queryByText("result text"), null);

        const toggle = screen.getByRole("button", { name: "activity.toolDetails" });
        await userEvent.click(toggle);

        const panel = container.querySelector(".tool-details-panel") as HTMLElement;
        assert.ok(panel.textContent?.includes('"toolNames"'));
        assert.ok(panel.textContent?.includes("result text"));
    });

    it("marks partial failures with a warning tone and names the tools that did not load", () => {
        const { container } = render(
            <ToolCardShell
                tool={addToolsCall({
                    added: ["pdfMerge"],
                    skipped: [],
                    unknown: ["missingTool"],
                    failed: [{ name: "brokenTool", error: "boom" }],
                    blocked: [{ name: "deniedTool", reason: "policy" }],
                })}
            />,
        );

        assert.ok(container.querySelector(".tool-presentation-inline--warning"));
        assert.equal(
            container.querySelector(".tool-inline-content")?.textContent,
            "activity.addToolsPartial(missingTool, brokenTool, deniedTool)",
        );
    });

    it("marks a batch where nothing loaded as danger rather than a green check", () => {
        const { container } = render(
            <ToolCardShell
                tool={addToolsCall({
                    added: [],
                    skipped: [],
                    unknown: ["missingTool"],
                    failed: [],
                    blocked: [{ name: "deniedTool", reason: "policy" }],
                })}
            />,
        );

        assert.ok(container.querySelector(".tool-presentation-inline--danger"));
        assert.equal(
            container.querySelector(".tool-inline-content")?.textContent,
            "activity.addToolsAllFailed(missingTool, deniedTool)",
        );
    });

    it("treats skipped-only batches and running calls as ordinary status text", () => {
        const { container } = render(
            <ToolCardShell
                tool={addToolsCall(
                    {
                        added: [],
                        skipped: ["pdfMerge", "configGet"],
                        unknown: [],
                        failed: [],
                        blocked: [],
                    },
                    { status: "running" },
                )}
            />,
        );
        assert.ok(container.querySelector(".tool-presentation-inline"));
        assert.equal(container.querySelector(".tool-presentation-inline--warning"), null);
        assert.equal(container.querySelector(".tool-presentation-inline--danger"), null);
        assert.equal(
            container.querySelector(".tool-inline-content")?.textContent,
            "activity.addToolsRunning(pdfMerge, configGet)",
        );
        assert.equal(
            container.querySelector(".tool-inline-content > span")?.getAttribute("title"),
            "activity.addToolsRunning(pdfMerge, configGet)",
        );

        cleanup();
        const settled = render(
            <ToolCardShell
                tool={addToolsCall({
                    added: [],
                    skipped: ["pdfMerge", "configGet"],
                    unknown: [],
                    failed: [],
                    blocked: [],
                })}
            />,
        );
        assert.equal(
            settled.container.querySelector(".tool-inline-content")?.textContent,
            "activity.addToolsLoaded(pdfMerge, configGet)",
        );
    });

    it("uses the localized error line instead of the body when addTools throws", () => {
        const { container } = render(
            <ToolCardShell
                tool={addToolsCall(
                    {},
                    { status: "error", resultText: "deferred registry unavailable\nstack" },
                )}
            />,
        );
        const alert = screen.getByRole("alert");
        assert.ok(alert.textContent?.includes("deferred registry unavailable"));
        assert.equal(alert.textContent?.includes("stack"), false);
        assert.equal(alert.getAttribute("title"), "deferred registry unavailable");
        assert.equal(container.querySelector(".tool-presentation-inline--danger"), null);
    });

    it("falls back to the tool name when addTools has no names and empty resultText", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    name: "addTools",
                    args: {},
                    details: {},
                    resultText: "",
                })}
            />,
        );
        assert.equal(container.querySelector(".tool-inline-content")?.textContent, "addTools");
    });
});

describe("ToolCardShell inline presentation (batch two)", () => {
    function contentOf(container: HTMLElement): string {
        return container.querySelector(".tool-inline-content")?.textContent ?? "";
    }

    it("todoWrite shows progress and the active item", () => {
        const todos = [
            { content: "a", status: "completed" },
            { content: "写 registry", status: "in_progress" },
            { content: "c", status: "pending" },
        ];
        const { container } = render(
            <ToolCardShell tool={call({ name: "todoWrite", args: { todos } })} />,
        );
        assert.ok(container.querySelector(".tool-presentation-inline"));
        assert.equal(contentOf(container), "activity.todoProgress(1/3 · 写 registry)");

        cleanup();
        const failed = render(
            <ToolCardShell
                tool={call({
                    name: "todoWrite",
                    args: {
                        todos: [
                            { content: "a", status: "failed" },
                            { content: "b", status: "completed" },
                        ],
                    },
                })}
            />,
        );
        assert.equal(contentOf(failed.container), "activity.todoProgress(2/2)");

        cleanup();
        const malformed = render(
            <ToolCardShell tool={call({ name: "todoWrite", args: { todos: "oops" } })} />,
        );
        assert.equal(contentOf(malformed.container), "todoWrite");
    });

    it("taskCreate shows the new list and flags an active-list refusal as warning", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    name: "taskCreate",
                    args: {
                        listName: "重构工具卡片",
                        tasks: [{ content: "a", status: "pending" }],
                    },
                    details: { listId: "list-1", taskCount: 1, taskIds: ["t-1"] },
                })}
            />,
        );
        assert.equal(contentOf(container), "activity.taskCreateDone(重构工具卡片 · 0/1)");
        assert.equal(container.querySelector(".tool-presentation-inline--warning"), null);

        cleanup();
        const blocked = render(
            <ToolCardShell
                tool={call({
                    name: "taskCreate",
                    args: { listName: "L", tasks: [] },
                    details: { listId: null, taskCount: 0, taskIds: [] },
                    resultText: "A task list is still active",
                })}
            />,
        );
        assert.ok(blocked.container.querySelector(".tool-presentation-inline--warning"));
        assert.equal(contentOf(blocked.container), "activity.taskCreateBlocked");

        cleanup();
        const running = render(
            <ToolCardShell
                tool={call({
                    name: "taskCreate",
                    args: { listName: "L", tasks: [] },
                    status: "running",
                })}
            />,
        );
        assert.equal(contentOf(running.container), "activity.taskCreateRunning(L)");
    });

    it("taskUpdate shows id and status literal", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    name: "taskUpdate",
                    args: { taskId: "t-3", updates: { status: "completed" } },
                })}
            />,
        );
        assert.equal(contentOf(container), "activity.taskUpdateDone(t-3 · completed)");

        cleanup();
        const running = render(
            <ToolCardShell
                tool={call({
                    name: "taskUpdate",
                    args: { taskId: "t-3", updates: { content: "x" } },
                    status: "running",
                })}
            />,
        );
        assert.equal(contentOf(running.container), "activity.taskUpdateRunning(t-3)");
    });

    it("write shows the short path inline and keeps content in the details panel", async () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    name: "write",
                    args: { path: "out/report.md", content: "SECRET BODY" },
                    resultText: "Successfully wrote to out/report.md",
                })}
            />,
        );
        assert.equal(contentOf(container), "activity.writeDone(out/report.md)");
        assert.equal(container.textContent?.includes("SECRET BODY"), false);

        await userEvent.click(screen.getByRole("button", { name: "activity.toolDetails" }));
        const panel = container.querySelector(".tool-details-panel") as HTMLElement;
        assert.ok(panel.textContent?.includes("SECRET BODY"));
        assert.ok(panel.textContent?.includes("Successfully wrote to out/report.md"));

        cleanup();
        const running = render(
            <ToolCardShell
                tool={call({
                    name: "write",
                    args: { path: "/a/very/long/absolute/path/to/out/report.md", content: "x" },
                    status: "running",
                })}
            />,
        );
        const runningContent = contentOf(running.container);
        assert.ok(runningContent.startsWith("activity.writeRunning("));
        assert.ok(runningContent.includes("…"));
    });

    it("planEnter shows the entered slug and a running line", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    name: "planEnter",
                    args: {},
                    details: { slug: "2026-12-05-3755f8", planPath: "/tmp/plan.md" },
                })}
            />,
        );
        assert.equal(contentOf(container), "activity.planEntered(2026-12-05-3755f8)");

        cleanup();
        const running = render(
            <ToolCardShell tool={call({ name: "planEnter", args: {}, status: "running" })} />,
        );
        assert.equal(contentOf(running.container), "activity.planEnterRunning");
    });

    it("skill shows loaded/subagent/not-found tones and running fallback", () => {
        const loaded = render(
            <ToolCardShell
                tool={call({
                    name: "skill",
                    args: { skill: "typed-name" },
                    details: { skillName: "resolved-name", found: true, runAs: "inline" },
                })}
            />,
        );
        assert.equal(contentOf(loaded.container), "activity.skillLoaded(resolved-name)");
        assert.equal(loaded.container.querySelector(".tool-presentation-inline--warning"), null);

        cleanup();
        const subagent = render(
            <ToolCardShell
                tool={call({
                    name: "skill",
                    args: { skill: "fan-out" },
                    details: { skillName: "fan-out", found: true, runAs: "subagent" },
                })}
            />,
        );
        assert.equal(contentOf(subagent.container), "activity.skillLoaded(fan-out · subagent)");

        cleanup();
        const missing = render(
            <ToolCardShell
                tool={call({
                    name: "skill",
                    args: { skill: "nope" },
                    details: { skillName: "nope", found: false },
                })}
            />,
        );
        assert.ok(missing.container.querySelector(".tool-presentation-inline--warning"));
        assert.equal(contentOf(missing.container), "activity.skillNotFound(nope)");

        cleanup();
        const running = render(
            <ToolCardShell
                tool={call({
                    name: "skill",
                    args: { skill: "design-sync" },
                    status: "running",
                })}
            />,
        );
        assert.equal(contentOf(running.container), "activity.skillLoading(design-sync)");
    });

    it("agentAbort reports whether the stop was requested", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    name: "agentAbort",
                    args: { subSessionId: "sub-1" },
                    details: { stopped: true },
                })}
            />,
        );
        assert.equal(contentOf(container), "activity.agentAbortStopped");

        cleanup();
        const notRunning = render(
            <ToolCardShell
                tool={call({
                    name: "agentAbort",
                    args: { subSessionId: "sub-1" },
                    details: { stopped: false },
                })}
            />,
        );
        assert.equal(contentOf(notRunning.container), "activity.agentAbortNotRunning");

        cleanup();
        const running = render(
            <ToolCardShell
                tool={call({
                    name: "agentAbort",
                    args: { subSessionId: "sub-1" },
                    status: "running",
                })}
            />,
        );
        assert.equal(contentOf(running.container), "activity.agentAbortRunning");
    });
});
