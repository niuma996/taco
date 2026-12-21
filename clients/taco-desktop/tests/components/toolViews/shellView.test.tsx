import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../src/components/toolViews/shellView";
import { resolveToolView } from "../../../src/components/toolViews/registry";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({
        t: (key: string) => key,
        i18n: { language: "en" },
    })),
}));

afterEach(() => {
    cleanup();
});

describe("ShellToolView sandbox indicators", () => {
    it("renders active, bypassed, and blocked sandbox badges from tool.details", () => {
        const view = resolveToolView("shell");
        const Body = view?.body;
        if (!Body) throw new Error("expected shell view body");

        render(
            <Body
                tool={{
                    id: "t1",
                    name: "shell",
                    args: { command: "echo hi" },
                    status: "ok",
                    details: { sandboxed: true, sandboxBackend: "seatbelt" },
                }}
            />,
        );
        expect(screen.getByLabelText("toolView.shellSandboxedBackend")).toBeTruthy();
        cleanup();

        render(
            <Body
                tool={{
                    id: "t2",
                    name: "shell",
                    args: { command: "curl https://example.com" },
                    status: "ok",
                    details: { sandboxed: false, sandboxBypassed: true },
                }}
            />,
        );
        expect(screen.getByLabelText("toolView.shellSandboxBypassed")).toBeTruthy();
        cleanup();

        render(
            <Body
                tool={{
                    id: "t3",
                    name: "shell",
                    args: { command: "ls" },
                    status: "error",
                    details: { sandboxed: false, sandboxBlocked: true },
                }}
            />,
        );
        expect(screen.getByLabelText("toolView.shellSandboxBlocked")).toBeTruthy();
    });
});
