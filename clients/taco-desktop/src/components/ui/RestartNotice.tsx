/**
 * RestartNotice — the shared "a restart is needed to apply this" strip.
 *
 * MCP servers, plugins and IM channels all defer a change to a background
 * restart. Each of them shows this same cluster, so the affordance looks and
 * behaves identically wherever it appears: one message line, one restart
 * button, and an optional leading control (the pending-change count).
 */
import type { ReactNode } from "react";
import { RestartButton } from "./RestartButton";

export interface RestartNoticeProps {
    /** Status line shown before the button. */
    message?: ReactNode;
    /** Optional leading control, e.g. the pending-change counter. */
    leading?: ReactNode;
    /** Label while idle. */
    restartLabel: string;
    /** Label shown while the background service is coming back. */
    restartingLabel: string;
    /** True while the restart is in flight. */
    restarting: boolean;
    onRestart: () => void;
    disabled?: boolean;
    size?: "sm" | "md";
    /** Hover detail for the restart button. */
    title?: string;
    className?: string;
}

export function RestartNotice(props: RestartNoticeProps): React.ReactElement {
    const {
        message,
        leading,
        restartLabel,
        restartingLabel,
        restarting,
        onRestart,
        disabled,
        size = "md",
        title,
        className,
    } = props;
    const classes = ["ui-restart-notice", className].filter(Boolean).join(" ");
    return (
        <span className={classes}>
            {leading}
            {message !== undefined && <span className="ui-restart-notice__text">{message}</span>}
            <RestartButton
                size={size}
                label={restartLabel}
                restartingLabel={restartingLabel}
                restarting={restarting}
                disabled={disabled}
                title={title}
                onClick={onRestart}
            />
        </span>
    );
}
