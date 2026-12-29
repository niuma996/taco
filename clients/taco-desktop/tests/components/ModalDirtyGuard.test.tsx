import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkillForm } from "../../src/components/skills/SkillForm";
import { Modal } from "../../src/components/ui/Modal";
import * as useI18n from "../../src/i18n/useI18n";

vi.spyOn(useI18n, "useT").mockReturnValue({
    t: (key: string) => key,
} as unknown as ReturnType<typeof useI18n.useT>);

afterEach(cleanup);

describe("Modal dirty unsaved-close guard", () => {
    it("closes immediately on Escape when clean", async () => {
        const onClose = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(
            <Modal open onClose={onClose} dirty={false} title="Clean">
                <p>Body</p>
            </Modal>,
        );

        await user.keyboard("{Escape}");
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByText("modal.unsavedTitle")).toBeNull();
    });

    it("prompts before discarding when dirty, focuses Keep editing, and restores focus on dismiss", async () => {
        const onClose = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(
            <Modal open onClose={onClose} dirty title="Dirty" showClose closeLabel="Close">
                <input aria-label="draft field" />
            </Modal>,
        );

        const field = screen.getByLabelText("draft field");
        field.focus();
        expect(document.activeElement).toBe(field);

        await user.keyboard("{Escape}");
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByText("Discard unsaved changes?")).toBeTruthy();

        const stayBtn = screen.getByRole("button", { name: "Keep editing" });
        await waitFor(() => expect(document.activeElement).toBe(stayBtn));

        await user.click(stayBtn);
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(field));

        const closeBtn = screen.getByRole("button", { name: "Close" });
        await user.click(closeBtn);
        expect(screen.getByText("Discard unsaved changes?")).toBeTruthy();

        await user.keyboard("{Escape}");
        expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(closeBtn));

        await user.click(closeBtn);
        await user.click(screen.getByRole("button", { name: "Discard changes" }));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("guards SkillForm once edited", async () => {
        const onCancel = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(<SkillForm onSave={vi.fn()} onCancel={onCancel} />);

        const nameInput = screen.getByRole("textbox", { name: /skills\.form\.name/ });
        await user.type(nameInput, "my-skill");
        await user.keyboard("{Escape}");

        expect(onCancel).not.toHaveBeenCalled();
        expect(screen.getByText("modal.unsavedTitle")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "modal.unsavedDiscard" }));
        expect(onCancel).toHaveBeenCalledTimes(1);
    });
});
