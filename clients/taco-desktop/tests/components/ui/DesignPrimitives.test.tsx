import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Badge } from "../../../src/components/ui/Badge";
import { Button } from "../../../src/components/ui/Button";
import { Callout } from "../../../src/components/ui/Callout";
import {
    DropdownMenu,
    DropdownMenuItem,
    DropdownMenuSeparator,
} from "../../../src/components/ui/DropdownMenu";
import { EmptyState } from "../../../src/components/ui/EmptyState";
import { IconButton } from "../../../src/components/ui/IconButton";
import { Modal } from "../../../src/components/ui/Modal";
import { SearchInput } from "../../../src/components/ui/SearchInput";
import { Select } from "../../../src/components/ui/Select";
import { SettingsRow, SettingsSection } from "../../../src/components/ui/SettingsSection";
import { TabList } from "../../../src/components/ui/TabList";

afterEach(cleanup);

describe("Phase 2 DESIGN.md UI primitives", () => {
    it("renders Badge tones, sizes, and tabular figures", () => {
        render(
            <Badge tone="inherit" size="xs" tabular>
                3
            </Badge>,
        );
        const badge = screen.getByText("3");
        expect(badge.className).toContain("ui-badge--inherit");
        expect(badge.className).toContain("ui-badge--xs");
        expect(badge.className).toContain("ui-tabular");
    });

    it("renders SettingsSection and SettingsRow with title, description, and control", () => {
        render(
            <SettingsSection title="General" action={<button type="button">Reset</button>}>
                <SettingsRow
                    title="Theme"
                    description="Switch between light and dark"
                    control={<button type="button">Toggle</button>}
                />
            </SettingsSection>,
        );
        expect(screen.getByText("General")).toBeDefined();
        expect(screen.getByText("Theme")).toBeDefined();
        expect(screen.getByText("Switch between light and dark")).toBeDefined();
        expect(screen.getByRole("button", { name: "Reset" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Toggle" })).toBeDefined();
        expect(document.querySelector(".ui-settings-section__body")).not.toBeNull();
    });

    it("renders a bare SettingsSection without the tonal body wrapper", () => {
        const { container } = render(
            <SettingsSection title="Plugins" variant="bare">
                <div className="plugins-grid">Plugin cards</div>
            </SettingsSection>,
        );
        const section = container.querySelector(".ui-settings-section");
        const content = screen.getByText("Plugin cards");

        expect(screen.getByText("Plugins")).toBeDefined();
        expect(section?.classList.contains("ui-settings-section--bare")).toBe(true);
        expect(container.querySelector(".ui-settings-section__body")).toBeNull();
        expect(content.parentElement).toBe(section);
    });

    it("labels the control from the row title when labelFor is set", () => {
        render(
            <SettingsRow
                title="Enabled"
                labelFor="toggle-1"
                control={<input id="toggle-1" type="checkbox" />}
            />,
        );
        const title = screen.getByText("Enabled");
        expect(title.tagName).toBe("LABEL");
        expect(title.getAttribute("for")).toBe("toggle-1");
        // Clicking the visible title activates the control it labels.
        const control = screen.getByLabelText("Enabled") as HTMLInputElement;
        expect(control.checked).toBe(false);
        fireEvent.click(title);
        expect(control.checked).toBe(true);
    });

    it("keeps the row title a plain element when it labels no control", () => {
        render(<SettingsRow title="Theme" description="Light or dark" />);
        expect(screen.getByText("Theme").tagName).toBe("DIV");
    });

    it("renders Callout tone and optional action", () => {
        render(
            <Callout tone="accent" action={<button type="button">Sync</button>}>
                Decoupled from outer scope
            </Callout>,
        );
        expect(screen.getByText("Decoupled from outer scope")).toBeDefined();
        expect(screen.getByRole("button", { name: "Sync" })).toBeDefined();
    });

    it("renders EmptyState title, description, and action", () => {
        render(
            <EmptyState
                title="No skills"
                description="Create one to get started"
                action={<Button variant="blue">New Skill</Button>}
            />,
        );
        expect(screen.getByText("No skills")).toBeDefined();
        expect(screen.getByText("Create one to get started")).toBeDefined();
        const btn = screen.getByRole("button", { name: "New Skill" });
        expect(btn.className).toContain("ui-btn--blue");
    });

    it("handles SearchInput value changes and clear button", () => {
        const onValueChange = vi.fn();
        const { rerender } = render(
            <SearchInput value="" onValueChange={onValueChange} placeholder="Filter..." />,
        );
        expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();

        fireEvent.change(screen.getByPlaceholderText("Filter..."), { target: { value: "git" } });
        expect(onValueChange).toHaveBeenCalledWith("git");

        rerender(
            <SearchInput
                value="git"
                onValueChange={onValueChange}
                placeholder="Filter..."
                size="sm"
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
        expect(onValueChange).toHaveBeenLastCalledWith("");
    });

    it("renders DropdownMenu items and separators when open", () => {
        const onDelete = vi.fn();
        render(
            <DropdownMenu open trigger={<IconButton aria-label="More" size="xl" />}>
                <DropdownMenuItem>Edit</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem tone="danger" onSelect={onDelete}>
                    Delete
                </DropdownMenuItem>
            </DropdownMenu>,
        );
        const trigger = screen.getByRole("button", { name: "More", hidden: true });
        expect(trigger.className).toContain("ui-icon-btn--xl");
        expect(screen.getByRole("menuitem", { name: "Edit" })).toBeDefined();
        const del = screen.getByRole("menuitem", { name: "Delete" });
        expect(del.className).toContain("ui-menu-item--danger");
    });

    it("supports Select pill variant", () => {
        render(
            <Select
                label="Scope target"
                variant="pill"
                value="ws-1"
                options={[
                    { value: "ws-1", label: "taco" },
                    { value: "ws-2", label: "docs" },
                ]}
                onValueChange={() => {}}
            />,
        );
        const trigger = screen.getByRole("combobox", { name: "Scope target" });
        expect(trigger.className).toContain("ui-select-trigger--pill");
    });

    it("supports Modal size presets, nested layer, and showClose button", () => {
        const onClose = vi.fn();
        render(
            <Modal
                open
                onClose={onClose}
                title="Settings"
                size="config"
                layer="nested"
                showClose
                closeLabel="Dismiss"
            >
                <p>Body</p>
            </Modal>,
        );
        const dialog = screen.getByRole("dialog");
        expect(dialog.className).toContain("ui-modal--config");
        expect(dialog.className).toContain("ui-modal--nested");
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps a disabled tab focusable for its hint, but only selects activatable tabs", () => {
        const onChange = vi.fn();
        render(
            <TabList
                label="Layers"
                variant="chip"
                value="first"
                items={[
                    { value: "first", label: "First" },
                    { value: "second", label: "Second" },
                    { value: "locked", label: "Locked", disabled: true },
                ]}
                onValueChange={onChange}
            />,
        );
        const first = screen.getByRole("tab", { name: "First" });
        const second = screen.getByRole("tab", { name: "Second" });
        const locked = screen.getByRole("tab", { name: "Locked" });
        // A disabled tab stays focusable so it can explain itself, and it is
        // marked with aria-disabled rather than the native disabled attribute.
        expect(locked.getAttribute("aria-disabled")).toBe("true");
        expect((locked as HTMLButtonElement).disabled).toBe(false);
        first.focus();
        fireEvent.keyDown(first, { key: "ArrowRight" });
        expect(document.activeElement).toBe(second);
        expect(onChange).toHaveBeenLastCalledWith("second");
        // Arrow keys reach the disabled tab; taking focus never activates it.
        fireEvent.keyDown(second, { key: "ArrowRight" });
        expect(document.activeElement).toBe(locked);
        expect(onChange).toHaveBeenLastCalledWith("second");
        // Home and End land on an activatable tab, so they are never dead keys.
        fireEvent.keyDown(locked, { key: "End" });
        expect(document.activeElement).toBe(second);
        expect(onChange).toHaveBeenLastCalledWith("second");
        fireEvent.keyDown(second, { key: "Home" });
        expect(document.activeElement).toBe(first);
        expect(onChange).toHaveBeenLastCalledWith("first");
    });
});
