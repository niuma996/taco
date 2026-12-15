/**
 * RestartNotice — the shared "a restart is needed to apply this" strip.
 *
 * Every group that defers a change to a background restart (MCP servers,
 * plugins, IM channels) shows the same message-and-button cluster, so the
 * affordance looks identical wherever it appears.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RestartNotice } from "../../../src/components/ui/RestartNotice";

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
