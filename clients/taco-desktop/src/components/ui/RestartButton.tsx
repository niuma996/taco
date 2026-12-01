// Restart the background service — one look for every restart affordance.
//
// Idle: a power glyph. In flight: the same button swaps to a spinner and
// the caller swaps the label to "重启中…". The label itself stays with the
// caller, so each pane can name what the restart is for ("强制重启" next to
// the MCP list, "重启后台服务" in the app settings).
//
// The color is not special-cased — it inherits the base button, so a restart
// reads like every other action in the panel it sits in.
import { LoaderCircle, Power } from "lucide-react";
import type { ComponentPropsWithRef } from "react";
import { Button } from "./Button";

export interface RestartButtonProps extends Omit<ComponentPropsWithRef<"button">, "onClick"> {
    /** Label while idle. */
    label: string;
    /** Label shown while the background service is coming back. */
    restartingLabel: string;
    /** True while the restart is in flight. */
    restarting: boolean;
    onClick: () => void;
    size?: "sm" | "md";
}

export function RestartButton({
    label,
    restartingLabel,
    restarting,
    onClick,
    size = "md",
    disabled,
    className,
    ...rest
}: RestartButtonProps) {
    return (
        <Button
            size={size}
            className={className}
            disabled={disabled || restarting}
            aria-busy={restarting || undefined}
            onClick={onClick}
            {...rest}
        >
            {restarting ? (
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
            ) : (
                <Power size={14} aria-hidden="true" />
            )}
            {restarting ? restartingLabel : label}
        </Button>
    );
}
