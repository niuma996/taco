/** BotCreateDialog — editable tool-policy presets and user override precedence. */

import type { BotTemplateSummary } from "@taco-ai/protocol";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotCreateDialog } from "../../../src/components/bots/BotCreateDialog";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

const templates: BotTemplateSummary[] = [
    {
        id: "engineer",
        name: "Software Engineer",
        description: "Builds and fixes.",
        source: "builtin",
        defaultToolsPolicy: {
            fsTools: "allow",
            shell: "allow",
            subagents: "allow",
            unattendedPolicy: "allow-scoped",
        },
        hasSkills: false,
        hasAgents: false,
    },
    {
        id: "copy-editor",
        name: "Copy Editor",
        description: "Polishes prose.",
        source: "builtin",
        defaultToolsPolicy: {
            fsTools: "read-only",
            shell: "deny",
            subagents: "deny",
            unattendedPolicy: "read-only",
        },
        hasSkills: false,
        hasAgents: false,
    },
];

function setup() {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const view = render(
        <BotCreateDialog open templates={templates} onClose={onClose} onCreate={onCreate} />,
    );
    return {
        onCreate,
        onClose,
        user: userEvent.setup({ delay: null }),
        setOpen: (open: boolean) =>
            view.rerender(
                <BotCreateDialog
                    open={open}
                    templates={templates}
                    onClose={onClose}
                    onCreate={onCreate}
                />,
            ),
    };
}

async function pickOption(
    user: ReturnType<typeof userEvent.setup>,
    comboboxName: string,
    optionText: string,
) {
    await user.click(screen.getByRole("combobox", { name: comboboxName }));
    const options = await screen.findAllByRole("option");
    const target = options.find((el) => el.textContent?.includes(optionText));
    expect(target, `option ${optionText}`).toBeTruthy();
    await user.click(target as HTMLElement);
}

describe("BotCreateDialog", () => {
    it("fills every editable policy control from the selected template", async () => {
        const { user } = setup();
        const policyTrigger = screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" });
        expect(policyTrigger.textContent).toContain("bots.unattendedReadOnly");

        await pickOption(user, "bots.templateLabel", "Software Engineer");
        expect(policyTrigger.textContent).toContain("bots.unattendedAllowScoped");
        expect(screen.getByRole("combobox", { name: "bots.fsToolsLabel" }).textContent).toContain(
            "bots.fsAllow",
        );
        expect(screen.getByRole("combobox", { name: "bots.shellLabel" }).textContent).toContain(
            "bots.shellAllowShort",
        );
        expect(screen.getByRole("combobox", { name: "bots.subagentsLabel" }).textContent).toContain(
            "bots.subagentsAllowShort",
        );

        await pickOption(user, "bots.templateLabel", "Copy Editor");
        expect(policyTrigger.textContent).toContain("bots.unattendedReadOnly");
        expect(screen.getByRole("combobox", { name: "bots.fsToolsLabel" }).textContent).toContain(
            "bots.fsReadOnly",
        );
        expect(screen.getByRole("combobox", { name: "bots.shellLabel" }).textContent).toContain(
            "bots.shellDenyShort",
        );
        expect(screen.getByRole("combobox", { name: "bots.subagentsLabel" }).textContent).toContain(
            "bots.subagentsDenyShort",
        );
    });

    it("submits the complete template policy and then the user's complete overrides", async () => {
        const { user, onCreate } = setup();

        await pickOption(user, "bots.templateLabel", "Software Engineer");
        await user.click(screen.getByRole("button", { name: "bots.createAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
        expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
            templateId: "engineer",
            toolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                unattendedPolicy: "allow-scoped",
            },
        });

        await pickOption(user, "bots.templateLabel", "Software Engineer");
        await pickOption(user, "bots.fsToolsLabel", "bots.fsReadOnly");
        await pickOption(user, "bots.shellLabel", "bots.shellDenyShort");
        await pickOption(user, "bots.subagentsLabel", "bots.subagentsDenyShort");
        await pickOption(user, "bots.unattendedPolicyLabel", "bots.unattendedQueueApproval");
        expect(screen.getByText("bots.unattendedQueueApprovalHonestHint")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "bots.createAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
        expect(onCreate.mock.calls[1]?.[0]).toMatchObject({
            toolsPolicy: {
                fsTools: "read-only",
                shell: "deny",
                subagents: "deny",
                unattendedPolicy: "queue-approval",
            },
        });

        // Switching templates again re-syncs to the template default.
        await pickOption(user, "bots.templateLabel", "Copy Editor");
        expect(
            screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" }).textContent,
        ).toContain("bots.unattendedReadOnly");
        expect(screen.getByRole("combobox", { name: "bots.fsToolsLabel" }).textContent).toContain(
            "bots.fsReadOnly",
        );
        expect(screen.getByRole("combobox", { name: "bots.shellLabel" }).textContent).toContain(
            "bots.shellDenyShort",
        );
        expect(screen.getByRole("combobox", { name: "bots.subagentsLabel" }).textContent).toContain(
            "bots.subagentsDenyShort",
        );
        expect(screen.queryByText("bots.unattendedQueueApprovalHonestHint")).toBeNull();
    });

    it("restores every system default when switching back to the blank template", async () => {
        const { user, onCreate } = setup();
        await pickOption(user, "bots.templateLabel", "Software Engineer");
        await pickOption(user, "bots.fsToolsLabel", "bots.fsDeny");

        await pickOption(user, "bots.templateLabel", "bots.templateBlank");
        expect(screen.getByRole("combobox", { name: "bots.fsToolsLabel" }).textContent).toContain(
            "bots.fsAllow",
        );
        expect(screen.getByRole("combobox", { name: "bots.shellLabel" }).textContent).toContain(
            "bots.shellAllowShort",
        );
        expect(screen.getByRole("combobox", { name: "bots.subagentsLabel" }).textContent).toContain(
            "bots.subagentsAllowShort",
        );
        expect(
            screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" }).textContent,
        ).toContain("bots.unattendedReadOnly");

        await user.click(screen.getByRole("button", { name: "bots.createAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
        expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
            toolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                unattendedPolicy: "read-only",
            },
        });
        expect(onCreate.mock.calls[0]?.[0]).not.toHaveProperty("templateId");
    });

    it("resets every policy control when the dialog is reopened", async () => {
        const { user, setOpen } = setup();
        await pickOption(user, "bots.templateLabel", "Copy Editor");

        setOpen(false);
        setOpen(true);

        expect(screen.getByRole("combobox", { name: "bots.fsToolsLabel" }).textContent).toContain(
            "bots.fsAllow",
        );
        expect(screen.getByRole("combobox", { name: "bots.shellLabel" }).textContent).toContain(
            "bots.shellAllowShort",
        );
        expect(screen.getByRole("combobox", { name: "bots.subagentsLabel" }).textContent).toContain(
            "bots.subagentsAllowShort",
        );
        expect(
            screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" }).textContent,
        ).toContain("bots.unattendedReadOnly");
    });
});
