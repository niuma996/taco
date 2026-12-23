/**
 * IconSwap — cross-fades icons by stacking all icons in one grid cell (no unmount/remount flicker).
 * Icons must share size: box takes larger, mismatch would clip outgoing icon.
 */
import type { ReactNode } from "react";

export interface IconSwapProps {
    /** The icons to stack, in the order they should be shown. */
    icons: ReactNode[];
    /** Index of the visible icon. */
    active: number;
    className?: string;
}

export function IconSwap({ icons, active, className }: IconSwapProps) {
    return (
        <span className={className ? `ui-icon-swap ${className}` : "ui-icon-swap"}>
            {icons.map((icon, i) => (
                <span key={i} data-icon-hidden={i === active ? "false" : "true"}>
                    {icon}
                </span>
            ))}
        </span>
    );
}
