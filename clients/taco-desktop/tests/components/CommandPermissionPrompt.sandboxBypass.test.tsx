import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPermissionPrompt } from "../../src/components/CommandPermissionPrompt";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({
        t: (key: string) => key,
        i18n: { language: "en" },
    })),
}));

afterEach(() => {
    cleanup();
});

describe("CommandPermissionPrompt — sandboxBypass", () => {
    it("shows the command, bypass hint, and only one-time allow/deny buttons", async () => {
        const onResolve = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(
            <CommandPermissionPrompt
                request={{
                    requestId: "req-sb",
                    command: "curl https://example.com",
                    kind: "sandboxBypass",
                    evaluation: {
                        risk: "destructive",
                        reason: "command failed under OS command sandbox",
                        persistentAllowed: false,
                    },
                }}
                onResolve={onResolve}
            />,
        );

        expect(screen.getByText(/sandboxBypass\.risk/)).toBeTruthy();
        expect(screen.getByText("curl https://example.com")).toBeTruthy();
        expect(screen.getByText("sandboxBypass.hint")).toBeTruthy();
        expect(
            screen.queryByRole("button", { name: "settings.permissionsAllowSession" }),
        ).toBeNull();
        expect(
            screen.queryByRole("button", { name: "settings.permissionsAlwaysAllow" }),
        ).toBeNull();

        await user.click(screen.getByRole("button", { name: "sandboxBypass.allowOnce" }));
        expect(onResolve).toHaveBeenCalledWith("req-sb", true, "once");
    });
});
