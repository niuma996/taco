import { type ArtifactSummary, ErrorCodes } from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ToolCardShell } from "../../../src/components/ToolCardShell";
import "../../../src/components/toolViews/artifactView";
import { ArtifactViewContext } from "../../../src/hooks/useArtifactViewContext";

vi.mock("../../../src/i18n/useI18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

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
