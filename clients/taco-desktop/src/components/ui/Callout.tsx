/**
 * Callout — flat tonal banner for scope notices, warnings, and hints.
 */
import type { ReactNode } from "react";

type CalloutTone = "neutral" | "info" | "ok" | "warn" | "danger" | "accent";

export interface CalloutProps {
    tone?: CalloutTone;
    role?: "note" | "status" | "alert";
    action?: ReactNode;
    className?: string;
    children: ReactNode;
}

export function Callout({ tone = "neutral", role, action, className, children }: CalloutProps) {
    const classes = ["ui-callout", `ui-callout--${tone}`, className].filter(Boolean).join(" ");
    const resolvedRole =
        role ?? (tone === "danger" ? "alert" : tone === "warn" ? "status" : "note");
    return (
        <div className={classes} role={resolvedRole}>
            <div className="ui-callout__body">{children}</div>
            {action !== undefined && <div className="ui-callout__action">{action}</div>}
        </div>
    );
}
