import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BotAvatarPicker } from "../../../src/components/bots/BotAvatarPicker";

describe("BotAvatarPicker", () => {
    it("renders 8 shape tiles, 8 color swatches, and 4 preview state toggles without persisting preview state", () => {
        const onChange = vi.fn();
        const { container } = render(
            <BotAvatarPicker value="morph:orb:ink" name="Analyst" onChange={onChange} />,
        );

        const shapeButtons = container.querySelectorAll(".bot-avatar-picker__option");
        const colorSwatches = container.querySelectorAll(".bot-avatar-picker__swatch");
        const stateButtons = container.querySelectorAll(".bot-avatar-picker__state-btn");

        expect(shapeButtons.length).toBe(8);
        expect(colorSwatches.length).toBe(8);
        expect(stateButtons.length).toBe(4);

        // Switching preview state updates preview only and does not call onChange.
        fireEvent.click(stateButtons[1] as HTMLButtonElement);
        expect(onChange).not.toHaveBeenCalled();

        // Picking a shape emits morph:<shape>:<color>.
        fireEvent.click(shapeButtons[1] as HTMLButtonElement);
        expect(onChange).toHaveBeenCalledWith("morph:squircle:ink");

        // Picking a color emits morph:<shape>:<color>.
        fireEvent.click(colorSwatches[2] as HTMLButtonElement);
        expect(onChange).toHaveBeenCalledWith("morph:orb:aurora");
    });

    it("shows upload hint when an image is active and resets to empty string", () => {
        const onChange = vi.fn();
        const { container } = render(
            <BotAvatarPicker
                value="data:image/png;base64,iVBORw0KGgo="
                name="PhotoBot"
                onChange={onChange}
            />,
        );
        expect(container.querySelector(".bot-avatar-picker__hint")).not.toBeNull();
        expect(container.querySelectorAll(".bot-avatar-picker__state-btn").length).toBe(0);

        const buttons = container.querySelectorAll(".bot-avatar-picker__actions button");
        // Second button is Reset.
        fireEvent.click(buttons[1] as HTMLButtonElement);
        expect(onChange).toHaveBeenCalledWith("");
    });
});
