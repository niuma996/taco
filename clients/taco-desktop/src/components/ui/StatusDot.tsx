/**
 * StatusDot — the shared connection-state mark.
 *
 * A card that reports a live state (an MCP server, an IM channel) draws this
 * dot next to its label, so every such card reads the same: same token, same
 * size, same placement. The label carries the meaning; the dot is decoration.
 */
import type { ReactNode } from "react";

export type StatusTone = "ok" | "pending" | "bad" | "muted";

export interface StatusDotProps {
    tone?: StatusTone;
    /** Text shown next to the dot. */
    children?: ReactNode;
    /** Hover detail for a state the label cannot spell out. */
    title?: string;
    /** Announce state changes to assistive tech (binding transitions arrive as pushes). */
    live?: "polite" | "assertive" | "off";
    className?: string;
}

export function StatusDot(props: StatusDotProps): React.ReactElement {
    const { tone = "muted", children, title, live, className } = props;
    const classes = ["ui-status", className].filter(Boolean).join(" ");
    return (
        <span className={classes} data-tone={tone} title={title} aria-live={live}>
            <span className="ui-status__dot" aria-hidden="true" />
            {children}
        </span>
    );
}
