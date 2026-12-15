/**
 * RuleChip — a command rule shown as a monospace pill.
 *
 * Permission rules are shell fragments, so they read as code (DESIGN.md
 * `rule-chip`: monospace, 11.5px, pill radius). The chip is the shared
 * rendering of that pill, wherever a rule is listed.
 */
import type { ReactNode } from "react";

export interface RuleChipProps {
    children: ReactNode;
    className?: string;
    /** Hover detail for a rule too long to show in full. */
    title?: string;
}

export function RuleChip({ children, className, title }: RuleChipProps) {
    const classes = ["ui-rule-chip", className].filter(Boolean).join(" ");
    return (
        <code className={classes} title={title}>
            {children}
        </code>
    );
}
