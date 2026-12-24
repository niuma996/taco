/**
 * BotGroupDialog — the entity dialog contract: shared modal shell, keyboard
 * dismissal, validation, and a busy state that cannot be dismissed or
 * double-submitted.
 */

import type { BotProfile } from "@taco-ai/protocol";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotGroupDialog } from "../../../src/components/bots/BotGroupDialog";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

const bots: BotProfile[] = [
    { id: "bot-a", name: "Analyst", handle: "analyst" },
    { id: "bot-b", name: "Writer", handle: "writer" },
] as unknown as BotProfile[];

function setup(overrides: Partial<React.ComponentProps<typeof BotGroupDialog>> = {}) {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(
        <BotGroupDialog
            open
            bots={bots}
            onClose={onClose}
            onCreate={onCreate}
            onUpdate={vi.fn().mockResolvedValue(undefined)}
            {...overrides}
        />,
    );
    return { onCreate, onClose, user: userEvent.setup({ delay: null }) };
}

describe("BotGroupDialog", () => {
    it("renders through the shared modal shell", () => {
        setup();
        const dialog = screen.getByRole("dialog");
        expect(dialog.className).toContain("ui-modal");
        expect(dialog.className).toContain("ui-modal--md");
        expect(screen.getByText("bots.createGroupTitle")).toBeTruthy();
    });

    it("closes on Escape", async () => {
        const { onClose, user } = setup();
        await user.keyboard("{Escape}");
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("refuses a nameless group and reports it", async () => {
        const { onCreate, user } = setup();
        await user.click(screen.getByRole("button", { name: "bots.createGroupAction" }));
        expect(onCreate).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toBe("bots.groupNameRequired");
    });

    it("creates with the checked members and the default relay limit", async () => {
        const { onCreate, user } = setup();
        await user.type(screen.getByPlaceholderText("bots.groupNamePlaceholder"), "Research");
        await user.click(screen.getByRole("button", { name: "bots.createGroupAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
        expect(onCreate).toHaveBeenCalledWith({
            name: "Research",
            description: "",
            memberBotIds: ["bot-a", "bot-b"],
            relayLimit: 4,
            allowExternalWrites: false,
        });
    });

    it("submits allowExternalWrites when the switch is toggled on", async () => {
        const { onCreate, user } = setup();
        await user.type(screen.getByPlaceholderText("bots.groupNamePlaceholder"), "Trusted");
        await user.click(
            screen.getByRole("switch", { name: "bots.groupAllowExternalWritesLabel" }),
        );
        await user.click(screen.getByRole("button", { name: "bots.createGroupAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
        expect(onCreate).toHaveBeenCalledWith({
            name: "Trusted",
            description: "",
            memberBotIds: ["bot-a", "bot-b"],
            relayLimit: 4,
            allowExternalWrites: true,
        });
    });

    it("ignores Escape and blocks a second submit while saving", async () => {
        let release: (() => void) | undefined;
        const onCreate = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                }),
        );
        const onClose = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(
            <BotGroupDialog
                open
                bots={bots}
                onClose={onClose}
                onCreate={onCreate}
                onUpdate={vi.fn().mockResolvedValue(undefined)}
            />,
        );
        await user.type(screen.getByPlaceholderText("bots.groupNamePlaceholder"), "Research");
        await user.click(screen.getByRole("button", { name: "bots.createGroupAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));

        await user.keyboard("{Escape}");
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "bots.saving" })).toHaveProperty(
            "disabled",
            true,
        );

        release?.();
    });
});
