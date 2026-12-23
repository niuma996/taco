/**
 * PopoverPanel — anchored panel for topbar menus: title row (optional trailing action) over scrolling body.
 * Owns Radix Popover wiring + surface chrome; callers supply trigger and rows. Controlled via open/onOpenChange (needed when read state depends on visibility) or uncontrolled.
 */
import * as Popover from "@radix-ui/react-popover";
import type { ReactElement, ReactNode } from "react";

export interface PopoverPanelProps {
    /** The control that opens the panel. */
    trigger: ReactElement;
    /** Title shown in the header row. */
    title: ReactNode;
    /** Trailing header control (e.g. "clear all"). */
    action?: ReactNode;
    /** Panel rows. */
    children: ReactNode;
    /** Surface modifier classes (e.g. a width variant). */
    className?: string;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /**
     * Which side of the trigger the panel opens on. Triggers live in the
     * topbar, so the default is `bottom`; Radix still flips when the viewport
     * leaves no room below.
     */
    side?: "top" | "bottom";
    /** Which edge of the trigger the panel aligns to. */
    align?: "start" | "center" | "end";
    /**
     * Stop Radix from closing the panel when focus leaves it. Use only when
     * a row inside the panel removes itself from the DOM (e.g. resolving an
     * approval), because focus falling back to the body would otherwise look
     * like the user left the panel. Escape and outside clicks still close.
     */
    keepOpenOnFocusLoss?: boolean;
}

export function PopoverPanel({
    trigger,
    title,
    action,
    children,
    className,
    open,
    onOpenChange,
    side = "bottom",
    align = "end",
    keepOpenOnFocusLoss = false,
}: PopoverPanelProps) {
    return (
        <Popover.Root open={open} onOpenChange={onOpenChange}>
            <Popover.Trigger asChild>{trigger}</Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    className={className ? `ui-popover-panel ${className}` : "ui-popover-panel"}
                    side={side}
                    sideOffset={6}
                    align={align}
                    collisionPadding={8}
                    aria-label={typeof title === "string" ? title : undefined}
                    // Rows carry their own controls, and resolving or dismissing
                    // one removes it from the DOM — focus then falls to the
                    // body, which Radix reads as focus leaving the panel and
                    // closes it, hiding whatever is still queued behind it.
                    // Escape and outside clicks still dismiss.
                    onFocusOutside={
                        keepOpenOnFocusLoss ? (event) => event.preventDefault() : undefined
                    }
                >
                    <div className="ui-popover-panel__header">
                        <span className="ui-popover-panel__title">{title}</span>
                        {action}
                    </div>
                    <div className="ui-popover-panel__body">{children}</div>
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    );
}
