/**
 * DropdownMenu — unified Radix DropdownMenu shell (Portal + shared `.ui-menu`
 * surface chrome) replacing ad-hoc topbar and sidebar menu wrappers.
 */
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react";

export interface DropdownMenuProps {
    trigger: ReactElement;
    children: ReactNode;
    align?: "start" | "center" | "end";
    side?: "top" | "bottom";
    sideOffset?: number;
    className?: string;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}

export function DropdownMenu({
    trigger,
    children,
    align = "end",
    side = "bottom",
    sideOffset = 6,
    className,
    open,
    onOpenChange,
}: DropdownMenuProps) {
    return (
        <DropdownMenuPrimitive.Root open={open} onOpenChange={onOpenChange}>
            <DropdownMenuPrimitive.Trigger asChild>{trigger}</DropdownMenuPrimitive.Trigger>
            <DropdownMenuPrimitive.Portal>
                <DropdownMenuPrimitive.Content
                    className={className ? `ui-menu ${className}` : "ui-menu"}
                    align={align}
                    side={side}
                    sideOffset={sideOffset}
                    collisionPadding={8}
                >
                    {children}
                </DropdownMenuPrimitive.Content>
            </DropdownMenuPrimitive.Portal>
        </DropdownMenuPrimitive.Root>
    );
}

export interface DropdownMenuItemProps
    extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> {
    tone?: "default" | "danger";
}

export function DropdownMenuItem({ tone = "default", className, ...rest }: DropdownMenuItemProps) {
    const classes = ["ui-menu-item", tone === "danger" && "ui-menu-item--danger", className]
        .filter(Boolean)
        .join(" ");
    return <DropdownMenuPrimitive.Item className={classes} {...rest} />;
}

export function DropdownMenuSeparator() {
    return <DropdownMenuPrimitive.Separator className="ui-menu-separator" />;
}
