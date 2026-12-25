import type { BotToolsPolicy, BotUnattendedPolicy } from "@taco-ai/protocol";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotPolicyFields } from "../../../src/components/bots/BotPolicyFields";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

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

describe("BotPolicyFields", () => {
    it("renders shell and subagent selects when handlers are provided and toggles queue-approval note", async () => {
        function Harness() {
            const [fsTools, setFsTools] = useState<BotToolsPolicy["fsTools"]>("allow");
            const [unattended, setUnattended] = useState<BotUnattendedPolicy>("read-only");
            const [shell, setShell] = useState<BotToolsPolicy["shell"]>("allow");
            const [subagents, setSubagents] = useState<BotToolsPolicy["subagents"]>("allow");
            return (
                <BotPolicyFields
                    fsTools={fsTools}
                    onFsToolsChange={setFsTools}
                    unattendedPolicy={unattended}
                    onUnattendedPolicyChange={setUnattended}
                    shell={shell}
                    onShellChange={setShell}
                    subagents={subagents}
                    onSubagentsChange={setSubagents}
                />
            );
        }

        const user = userEvent.setup({ delay: null });
        render(<Harness />);

        expect(screen.queryByText("bots.unattendedQueueApprovalHonestHint")).toBeNull();
        expect(screen.getByRole("combobox", { name: "bots.shellLabel" })).toBeTruthy();
        expect(screen.getByRole("combobox", { name: "bots.subagentsLabel" })).toBeTruthy();

        await pickOption(user, "bots.fsToolsLabel", "bots.fsReadOnly");
        await pickOption(user, "bots.unattendedPolicyLabel", "bots.unattendedQueueApproval");
        await pickOption(user, "bots.shellLabel", "bots.shellDenyShort");
        await pickOption(user, "bots.subagentsLabel", "bots.subagentsDenyShort");

        expect(screen.getByRole("combobox", { name: "bots.fsToolsLabel" }).textContent).toContain(
            "bots.fsReadOnly",
        );
        expect(screen.getByRole("combobox", { name: "bots.shellLabel" }).textContent).toContain(
            "bots.shellDenyShort",
        );
        expect(screen.getByRole("combobox", { name: "bots.subagentsLabel" }).textContent).toContain(
            "bots.subagentsDenyShort",
        );
        expect(screen.getByText("bots.unattendedQueueApprovalHonestHint")).toBeTruthy();
    });

    it("omits shell and subagent selects when not provided", () => {
        render(
            <BotPolicyFields
                fsTools="read-only"
                onFsToolsChange={vi.fn()}
                unattendedPolicy="queue-approval"
                onUnattendedPolicyChange={vi.fn()}
            />,
        );

        expect(screen.getByRole("combobox", { name: "bots.fsToolsLabel" })).toBeTruthy();
        expect(screen.getByRole("combobox", { name: "bots.unattendedPolicyLabel" })).toBeTruthy();
        expect(screen.queryByRole("combobox", { name: "bots.shellLabel" })).toBeNull();
        expect(screen.queryByRole("combobox", { name: "bots.subagentsLabel" })).toBeNull();
        expect(screen.getByText("bots.unattendedQueueApprovalHonestHint")).toBeTruthy();
    });
});
