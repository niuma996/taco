import type { ReactNode } from "react";
import { IconButton } from "../ui/IconButton";
import { Tooltip } from "../ui/Tooltip";

interface ScheduleIconActionProps {
    label: string;
    tooltip?: string;
    icon: ReactNode;
    disabled?: boolean;
    danger?: boolean;
    onClick: () => void;
}

/** Icon action with a hoverable trigger span so tooltips also work while disabled. */
export function ScheduleIconAction({
    label,
    tooltip,
    icon,
    disabled = false,
    danger = false,
    onClick,
}: ScheduleIconActionProps) {
    return (
        <Tooltip label={tooltip ?? label}>
            <span className="schedules-action-slot">
                <IconButton
                    aria-label={label}
                    tone={danger ? "danger" : "default"}
                    disabled={disabled}
                    onClick={onClick}
                >
                    {icon}
                </IconButton>
            </span>
        </Tooltip>
    );
}
