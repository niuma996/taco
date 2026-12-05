import { type ArtifactSummary, ErrorCodes } from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ToolCardShell } from "../../../src/components/ToolCardShell";
import "../../../src/components/toolViews/artifactView";
import "../../../src/components/toolViews/planExitView";
import { ArtifactViewContext } from "../../../src/hooks/useArtifactViewContext";
import { AskUserProvider } from "../../../src/hooks/useAskUser";

vi.mock("../../../src/i18n/useI18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

vi.mock("@tauri-apps/api/core", () => ({
    convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: vi.fn() }));

afterEach(() => {
    cleanup();
    vi.resetAllMocks();
});

const artifact: ArtifactSummary = {
    version: 1,
    id: "a".repeat(64),
    kind: "directory",
    name: "site",
    mimeType: "application/x-directory",
    size: 12,
    entryCount: 2,
};

it("loads a directory by the owning session and renders entries as text", async () => {
    const artifactInspect = vi.fn(async () => ({ artifact, entries: ["index.html", "assets/"] }));
    const artifactRead = vi.fn();
    render(
        <ArtifactViewContext.Provider
            value={{
                cwd: "/workspace",
                sid: "session",
                client: { artifactInspect, artifactRead, getServerCapabilities: () => undefined },
            }}
        >
            <ToolCardShell
                tool={{
                    id: "tool",
                    name: "publishArtifact",
                    status: "ok",
                    args: { path: "not-used" },
                    details: { artifact },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    expect(artifactInspect).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "artifact.open" }));
    expect(await screen.findByText("index.html")).toBeTruthy();
    expect(screen.getByText("artifact.localOnly")).toBeTruthy();
    expect(artifactInspect).toHaveBeenCalledWith({
        workspace: "/workspace",
        sessionId: "session",
        artifactId: artifact.id,
    });
    expect(artifactRead).not.toHaveBeenCalled();
});

it("reports a removed snapshot without using the original path", async () => {
    const artifactInspect = vi.fn(async () => {
        throw new RpcRemoteError(ErrorCodes.NotFound, "gone");
    });
    render(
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
                tool={{
                    id: "tool",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "artifact.open" }));
    expect(await screen.findByText("artifact.expired")).toBeTruthy();
});

it("only reads and writes a file after a save destination is chosen", async () => {
    const file: ArtifactSummary = {
        ...artifact,
        kind: "file",
        name: "output.txt",
        mimeType: "text/plain",
        size: 3,
        entryCount: 0,
    };
    const artifactInspect = vi.fn(async () => ({ artifact: file }));
    const artifactRead = vi
        .fn()
        .mockResolvedValueOnce({ data: btoa("ab") })
        .mockResolvedValueOnce({ data: btoa("c") })
        .mockResolvedValueOnce({ data: btoa("ab") })
        .mockResolvedValueOnce({ data: null });
    vi.mocked(save)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("/saved/output.txt")
        .mockResolvedValueOnce("/saved/partial.txt");
    render(
        <ArtifactViewContext.Provider
            value={{
                cwd: "/workspace",
                sid: "session",
                client: { artifactInspect, artifactRead, getServerCapabilities: () => undefined },
            }}
        >
            <ToolCardShell
                tool={{
                    id: "tool",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact: file },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "artifact.preview" }));
    await userEvent.click(await screen.findByRole("button", { name: "artifact.save" }));
    expect(artifactRead).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "artifact.save" }));
    expect(artifactRead).toHaveBeenCalledWith({
        workspace: "/workspace",
        sessionId: "session",
        artifactId: file.id,
        offset: 0,
    });
    expect(artifactRead).toHaveBeenNthCalledWith(2, expect.objectContaining({ offset: 2 }));
    expect(writeFile).toHaveBeenCalledWith("/saved/output.txt", Uint8Array.of(97, 98, 99));
    await userEvent.click(screen.getByRole("button", { name: "artifact.save" }));
    expect(await screen.findByText("artifact.saveFailed")).toBeTruthy();
    expect(writeFile).toHaveBeenCalledTimes(1);
});

it("offers direct download on the card for non-previewable files", async () => {
    const pdf: ArtifactSummary = {
        ...artifact,
        kind: "file",
        name: "report.pdf",
        mimeType: "application/pdf",
        size: 4,
        entryCount: 0,
    };
    const artifactInspect = vi.fn();
    const artifactRead = vi.fn(async () => ({ data: btoa("%PDF") }));
    vi.mocked(save).mockResolvedValueOnce("/saved/report.pdf");
    render(
        <ArtifactViewContext.Provider
            value={{
                cwd: "/workspace",
                sid: "session",
                client: { artifactInspect, artifactRead, getServerCapabilities: () => undefined },
            }}
        >
            <ToolCardShell
                tool={{
                    id: "tool",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact: pdf },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "artifact.save" }));
    expect(artifactInspect).not.toHaveBeenCalled();
    expect(artifactRead).toHaveBeenCalledWith({
        workspace: "/workspace",
        sessionId: "session",
        artifactId: pdf.id,
        offset: 0,
    });
    expect(writeFile).toHaveBeenCalledWith("/saved/report.pdf", Uint8Array.of(37, 80, 68, 70));
    expect(screen.getByRole("button", { name: "artifact.details" })).toBeTruthy();
});

it("opens the right-side files drawer for directories when available", async () => {
    const onOpenFilesDrawer = vi.fn();
    const artifactInspect = vi.fn();
    render(
        <ArtifactViewContext.Provider
            value={{
                cwd: "/workspace",
                sid: "session",
                client: {
                    artifactInspect,
                    artifactRead: vi.fn(),
                    getServerCapabilities: () => undefined,
                },
                onOpenFilesDrawer,
            }}
        >
            <ToolCardShell
                tool={{
                    id: "tool",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "artifact.openDirectory" }));
    expect(onOpenFilesDrawer).toHaveBeenCalledOnce();
    expect(artifactInspect).not.toHaveBeenCalled();
});

it("renders single-file HTML inline via taco-artifact protocol when previewRoute is present", async () => {
    const htmlFile: ArtifactSummary = {
        ...artifact,
        kind: "file",
        name: "walkthrough.html",
        title: "Architecture Walkthrough",
        mimeType: "text/html",
        size: 32,
        entryCount: 0,
    };
    const scope = "f".repeat(64);
    const artifactInspect = vi.fn(async () => ({
        artifact: htmlFile,
        preview: { kind: "text" as const, data: "<h1>Interactive Flow</h1>" },
        previewRoute: `${scope}/${htmlFile.id}/walkthrough.html`,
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
                tool={{
                    id: "tool-html",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact: htmlFile },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    const frame = container.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("src")).toBe(
        `taco-artifact://localhost/${scope}/${htmlFile.id}/walkthrough.html`,
    );
    expect(frame?.getAttribute("srcdoc")).toBeNull();
});

it("renders a directory artifact with htmlEntry inline via taco-artifact protocol", async () => {
    const webDir: ArtifactSummary = {
        ...artifact,
        kind: "directory",
        name: "demo-site",
        title: "Interactive Demo",
        htmlEntry: "index.html",
    };
    const scope = "e".repeat(64);
    const artifactInspect = vi.fn(async () => ({
        artifact: webDir,
        entries: ["index.html", "index.js", "style.css"],
        localEntryPath: "/taco/artifacts/scope/id/content/index.html",
        previewRoute: `${scope}/${webDir.id}/index.html`,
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
                tool={{
                    id: "tool-dir",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact: webDir },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    const frame = container.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("src")).toBe(
        `taco-artifact://localhost/${scope}/${webDir.id}/index.html`,
    );
});

it("falls back to HTML iframe preview in modal for legacy directories without htmlEntry in summary", async () => {
    const scope = "9".repeat(64);
    const artifactInspect = vi.fn(async () => ({
        artifact,
        entries: ["index.html", "index.js"],
        localEntryPath: "/taco/artifacts/scope/id/content/index.html",
        previewRoute: `${scope}/${artifact.id}/index.html`,
    }));
    render(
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
                tool={{
                    id: "tool-legacy-dir",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    expect(artifactInspect).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "artifact.open" }));
    await waitFor(() => expect(document.querySelector("iframe.artifact-modal-html")).toBeTruthy());
    const frame = document.querySelector("iframe.artifact-modal-html");
    expect(frame?.getAttribute("src")).toBe(
        `taco-artifact://localhost/${scope}/${artifact.id}/index.html`,
    );
});

it("renders Markdown and SVG inline while keeping JSON code files compact", async () => {
    const mdFile: ArtifactSummary = {
        ...artifact,
        kind: "file",
        name: "plan.md",
        mimeType: "text/markdown",
        size: 24,
        entryCount: 0,
    };
    const svgFile: ArtifactSummary = {
        ...artifact,
        id: "b".repeat(64),
        kind: "file",
        name: "arch.svg",
        mimeType: "image/svg+xml",
        size: 32,
        entryCount: 0,
    };
    const jsonFile: ArtifactSummary = {
        ...artifact,
        id: "c".repeat(64),
        kind: "file",
        name: "config.json",
        mimeType: "application/json",
        size: 16,
        entryCount: 0,
    };
    const artifactInspect = vi.fn(async ({ artifactId }: { artifactId: string }) => {
        if (artifactId === mdFile.id) {
            return {
                artifact: mdFile,
                preview: { kind: "text" as const, data: "## Plan Heading" },
            };
        }
        return {
            artifact: svgFile,
            preview: { kind: "image" as const, data: btoa("<svg></svg>") },
        };
    });
    render(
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
                tool={{
                    id: "t-md",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact: mdFile },
                }}
            />
            <ToolCardShell
                tool={{
                    id: "t-svg",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact: svgFile },
                }}
            />
            <ToolCardShell
                tool={{
                    id: "t-json",
                    name: "publishArtifact",
                    status: "ok",
                    args: {},
                    details: { artifact: jsonFile },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    expect(await screen.findByRole("heading", { name: "Plan Heading" })).toBeTruthy();
    const svgImg = await screen.findByAltText("arch.svg");
    expect(svgImg.getAttribute("src")).toContain("data:image/svg+xml;base64,");
    // JSON code file should not eagerly inspect on mount.
    expect(artifactInspect).toHaveBeenCalledTimes(2);
});

it("renders the attached plan Markdown artifact inside PlanExitToolView", async () => {
    const planArtifact: ArtifactSummary = {
        ...artifact,
        id: "d".repeat(64),
        kind: "file",
        name: "2026-12-05-abc123.md",
        title: "Plan: 2026-12-05-abc123",
        mimeType: "text/markdown",
        size: 30,
        entryCount: 0,
    };
    const artifactInspect = vi.fn(async () => ({
        artifact: planArtifact,
        preview: { kind: "text" as const, data: "# Implementation Plan\n\n- Step A" },
    }));
    const dispatchAskUser = vi.fn();
    render(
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
            <AskUserProvider
                cwd="/workspace"
                sid="session"
                dispatchAskUser={dispatchAskUser}
                setAskUserAnswers={vi.fn()}
            >
                <ToolCardShell
                    tool={{
                        id: "t-plan-exit",
                        name: "planExit",
                        status: "ok",
                        args: {},
                        details: {
                            waiting: true,
                            planContent: "# Implementation Plan",
                            artifact: planArtifact,
                            questions: [
                                {
                                    question: "Approve this plan?",
                                    header: "planExit",
                                    options: [
                                        { label: "Approve", description: "Go ahead" },
                                        { label: "Reject", description: "Revise" },
                                        { label: "Cancel", description: "Discard" },
                                    ],
                                    multiSelect: false,
                                },
                            ],
                        },
                    }}
                />
            </AskUserProvider>
        </ArtifactViewContext.Provider>,
    );
    expect(await screen.findByRole("heading", { name: "Implementation Plan" })).toBeTruthy();
    expect(screen.getByText("plan.approvalQuestion")).toBeTruthy();
    expect(screen.getByText("plan.approveLabel")).toBeTruthy();
    expect(screen.getByText("plan.rejectLabel")).toBeTruthy();
    await userEvent.click(screen.getByText("plan.cancelLabel"));
    expect(dispatchAskUser).toHaveBeenCalledWith(
        expect.objectContaining({
            answers: { "Approve this plan?": "Cancel" },
        }),
    );
});
