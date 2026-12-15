/**
 * Badge — semantic pill label (DESIGN.md). Replaces ad-hoc status badges and
 * counter pills across settings, catalog lists, tables, and topbar chrome.
 */
import type { ComponentPropsWithoutRef } from "react";

export type BadgeTone = "neutral" | "accent" | "ok" | "info" | "warn" | "danger" | "inherit";
type BadgeSize = "md" | "xs";

export interface BadgeProps extends ComponentPropsWithoutRef<"span"> {
    tone?: BadgeTone;
    size?: BadgeSize;
    tabular?: boolean;
}

export function Badge({
    tone = "neutral",
    size = "md",
    tabular = false,
    className,
    ...rest
}: BadgeProps) {
    const classes = [
        "ui-badge",
        `ui-badge--${tone}`,
        size === "xs" && "ui-badge--xs",
        tabular && "ui-tabular",
        className,
    ]
        .filter(Boolean)
        .join(" ");
    return <span className={classes} {...rest} />;
}
