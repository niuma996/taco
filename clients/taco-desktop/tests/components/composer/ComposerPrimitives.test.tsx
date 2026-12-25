import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    ComposerAttachments,
    ComposerDropHint,
} from "../../../src/components/composer/ComposerAttachments";
import { ComposerSendButton } from "../../../src/components/composer/ComposerSendButton";
import { QuoteBar } from "../../../src/components/composer/QuoteBar";
import type { StagedAttachment } from "../../../src/lib/attachments";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

describe("composer primitives", () => {
    it("QuoteBar renders quotes, supports removal, disables remove buttons, and returns null when empty", async () => {
        const { container, rerender } = render(<QuoteBar quotes={[]} />);
        expect(container.firstChild).toBeNull();

        const onRemove = vi.fn();
        const user = userEvent.setup({ delay: null });
        rerender(
            <QuoteBar
                quotes={[
                    { messageId: "m1", role: "user", text: "first\n  quote" },
                    { messageId: "m2", role: "assistant", text: "second quote" },
                ]}
                onRemove={onRemove}
            />,
        );

        expect(screen.getByText("first quote")).toBeTruthy();
        expect(screen.getByText("second quote")).toBeTruthy();
        const removeButtons = screen.getAllByRole("button", { name: "message.removeQuote" });
        await user.click(removeButtons[1] as HTMLElement);
        expect(onRemove).toHaveBeenCalledWith(1);

        rerender(
            <QuoteBar
                quotes={[{ messageId: "m1", role: "user", text: "locked" }]}
                disabled
                onRemove={onRemove}
            />,
        );
        expect(
            (screen.getByRole("button", { name: "message.removeQuote" }) as HTMLButtonElement)
                .disabled,
        ).toBe(true);
    });

    it("ComposerDropHint and ComposerAttachments render separately in drop-hint, quote-bar, attachment-bar order", async () => {
        const { container, rerender } = render(<ComposerDropHint dragging={false} />);
        expect(container.firstChild).toBeNull();

        const emptyAttachments = render(
            <ComposerAttachments attachments={[]} onRemove={vi.fn()} />,
        );
        expect(emptyAttachments.container.firstChild).toBeNull();

        const onRemove = vi.fn();
        const user = userEvent.setup({ delay: null });
        const attachments: StagedAttachment[] = [
            { id: "a1", name: "notes.txt", mimeType: "text/plain", size: 120, kind: "file" },
        ];
        rerender(
            <div>
                <ComposerDropHint dragging />
                <QuoteBar quotes={[{ messageId: "m1", role: "user", text: "quoted" }]} />
                <ComposerAttachments attachments={attachments} onRemove={onRemove} disabled />
            </div>,
        );

        const dropHint = screen.getByText("input.dropFiles");
        const quoteBar = screen.getByText("quoted").closest(".quote-bar") as HTMLElement;
        const attachmentBar = screen
            .getByText("notes.txt")
            .closest(".attachment-bar") as HTMLElement;
        expect(
            dropHint.compareDocumentPosition(quoteBar) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
            quoteBar.compareDocumentPosition(attachmentBar) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
            (screen.getByRole("button", { name: "input.removeAttachment" }) as HTMLButtonElement)
                .disabled,
        ).toBe(true);

        rerender(
            <div>
                <ComposerDropHint dragging={false} />
                <QuoteBar quotes={[{ messageId: "m1", role: "user", text: "quoted" }]} />
                <ComposerAttachments attachments={attachments} onRemove={onRemove} />
            </div>,
        );
        expect(screen.queryByText("input.dropFiles")).toBeNull();
        await user.click(screen.getByRole("button", { name: "input.removeAttachment" }));
        expect(onRemove).toHaveBeenCalledWith(0);
    });

    it("ComposerSendButton switches between send and stop modes", async () => {
        const onClick = vi.fn();
        const user = userEvent.setup({ delay: null });
        const { rerender } = render(
            <ComposerSendButton mode="send" label="Send" onClick={onClick} />,
        );

        const sendBtn = screen.getByRole("button", { name: "Send" });
        expect(sendBtn.className).toContain("send");
        await user.click(sendBtn);
        expect(onClick).toHaveBeenCalledTimes(1);

        rerender(<ComposerSendButton mode="stop" label="Stop" onClick={onClick} disabled />);
        const stopBtn = screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement;
        expect(stopBtn.className).toContain("stop");
        expect(stopBtn.disabled).toBe(true);
    });
});
