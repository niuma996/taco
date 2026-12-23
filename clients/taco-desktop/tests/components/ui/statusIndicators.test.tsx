import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RestartNotice } from "../../../src/components/ui/RestartNotice";
import { StatusDot } from "../../../src/components/ui/StatusDot";

describe("StatusDot", () => {
    afterEach(cleanup);

    describe("StatusDot", () => {
        it("renders the label next to a tone-coloured dot", () => {
            render(<StatusDot tone="ok">Connected</StatusDot>);
            const label = screen.getByText("Connected");
            expect(label.className).toContain("ui-status");
            expect(label.getAttribute("data-tone")).toBe("ok");
            const dot = label.querySelector(".ui-status__dot");
            expect(dot).not.toBeNull();
            // The dot is decoration — the label carries the meaning.
            expect(dot?.getAttribute("aria-hidden")).toBe("true");
        });

        it("defaults to the muted tone and keeps a custom class", () => {
            render(<StatusDot className="extra">Unknown</StatusDot>);
            const label = screen.getByText("Unknown");
            expect(label.getAttribute("data-tone")).toBe("muted");
            expect(label.className).toContain("extra");
        });

        it("carries the title on the wrapper for the hover detail", () => {
            render(
                <StatusDot tone="bad" title="connection refused">
                    Error
                </StatusDot>,
            );
            expect(screen.getByText("Error").getAttribute("title")).toBe("connection refused");
        });
    });
});

describe("RestartNotice", () => {
    afterEach(cleanup);

    describe("RestartNotice", () => {
        it("renders the message and the shared restart button", () => {
            render(
                <RestartNotice
                    message="Changes apply after a restart"
                    restartLabel="Restart"
                    restartingLabel="Restarting…"
                    restarting={false}
                    onRestart={vi.fn()}
                />,
            );
            const notice = screen.getByText("Changes apply after a restart");
            expect(notice.className).toContain("ui-restart-notice__text");
            const button = screen.getByRole("button", { name: "Restart" });
            expect(button.className).toContain("ui-btn");
        });

        it("swaps the label and blocks the action while the restart is in flight", () => {
            const onRestart = vi.fn();
            render(
                <RestartNotice
                    message="Changes apply after a restart"
                    restartLabel="Restart"
                    restartingLabel="Restarting…"
                    restarting
                    onRestart={onRestart}
                />,
            );
            const button = screen.getByRole("button", { name: "Restarting…" });
            expect((button as HTMLButtonElement).disabled).toBe(true);
            fireEvent.click(button);
            expect(onRestart).not.toHaveBeenCalled();
        });

        it("renders an optional leading control next to the message", () => {
            render(
                <RestartNotice
                    leading={<button type="button">2 pending</button>}
                    message="Changes apply after a restart"
                    restartLabel="Restart"
                    restartingLabel="Restarting…"
                    restarting={false}
                    onRestart={vi.fn()}
                />,
            );
            expect(screen.getByRole("button", { name: "2 pending" })).toBeTruthy();
            expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();
        });
    });
});
