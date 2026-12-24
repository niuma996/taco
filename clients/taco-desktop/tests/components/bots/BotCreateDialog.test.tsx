/**
 * BotCreateDialog — template policy sync, tool-policy summary visibility, and
 * user override precedence when creating a bot from a template.
 */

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
    render(<BotCreateDialog open templates={templates} onClose={onClose} onCreate={onCreate} />);
    return { onCreate, onClose, user: userEvent.setup({ delay: null }) };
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
    it("syncs template unattendedPolicy and shows the template tool summary", async () => {
        const { user } = setup();
        const policyTrigger = screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" });
        expect(policyTrigger.textContent).toContain("bots.unattendedReadOnly");

        await pickOption(user, "bots.templateLabel", "Software Engineer");
        expect(policyTrigger.textContent).toContain("bots.unattendedAllowScoped");
        expect(
            screen.getByText("bots.fsAllow · bots.shellAllowShort · bots.subagentsAllowShort"),
        ).toBeTruthy();

        await pickOption(user, "bots.templateLabel", "Copy Editor");
        expect(policyTrigger.textContent).toContain("bots.unattendedReadOnly");
        expect(
            screen.getByText("bots.fsReadOnly · bots.shellDenyShort · bots.subagentsDenyShort"),
        ).toBeTruthy();
    });

    it("submits the template policy by default, the user's override when changed, and resets on switch", async () => {
        const { user, onCreate } = setup();

        await pickOption(user, "bots.templateLabel", "Software Engineer");
        await user.click(screen.getByRole("button", { name: "bots.createAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
        expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
            templateId: "engineer",
            toolsPolicy: { unattendedPolicy: "allow-scoped" },
        });

        await pickOption(user, "bots.templateLabel", "Software Engineer");
        await pickOption(user, "bots.unattendedPolicyLabel", "bots.unattendedQueueApproval");
        expect(screen.getByText("bots.unattendedQueueApprovalHonestHint")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "bots.createAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
        expect(onCreate.mock.calls[1]?.[0]).toMatchObject({
            toolsPolicy: { unattendedPolicy: "queue-approval" },
        });

        // Switching templates again re-syncs to the template default.
        await pickOption(user, "bots.templateLabel", "Copy Editor");
        expect(
            screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" }).textContent,
        ).toContain("bots.unattendedReadOnly");
        expect(screen.queryByText("bots.unattendedQueueApprovalHonestHint")).toBeNull();
    });

    it("resets the unattended policy when switching back to the blank template", async () => {
        const { user, onCreate } = setup();
        await pickOption(user, "bots.templateLabel", "Software Engineer");
        expect(
            screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" }).textContent,
        ).toContain("bots.unattendedAllowScoped");

        await pickOption(user, "bots.templateLabel", "bots.templateBlank");
        expect(
            screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" }).textContent,
        ).toContain("bots.unattendedReadOnly");

        await user.click(screen.getByRole("button", { name: "bots.createAction" }));
        await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
        expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
            toolsPolicy: { unattendedPolicy: "read-only" },
        });
        expect(onCreate.mock.calls[0]?.[0]).not.toHaveProperty("templateId");
    });
});
