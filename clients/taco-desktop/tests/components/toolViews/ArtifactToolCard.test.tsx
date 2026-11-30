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
                    name: "publish_artifact",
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
                    name: "publish_artifact",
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
    const artifactRead = vi.fn(async () => ({ data: btoa("abc") }));
    vi.mocked(save).mockResolvedValueOnce(null).mockResolvedValueOnce("/saved/output.txt");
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
                    name: "publish_artifact",
                    status: "ok",
                    args: {},
                    details: { artifact: file },
                }}
            />
        </ArtifactViewContext.Provider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "artifact.open" }));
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
    expect(writeFile).toHaveBeenCalledWith("/saved/output.txt", Uint8Array.of(97, 98, 99));
});
