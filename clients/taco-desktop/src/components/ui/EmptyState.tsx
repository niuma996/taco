/**
 * EmptyState — soft tonal rounded placeholder for empty lists and panels.
 */
import type { ReactNode } from "react";

export interface EmptyStateProps {
    title?: ReactNode;
    description?: ReactNode;
    action?: ReactNode;
    className?: string;
    children?: ReactNode;
}

export function EmptyState({ title, description, action, className, children }: EmptyStateProps) {
    return (
        <div className={className ? `ui-empty-box ${className}` : "ui-empty-box"}>
            {title !== undefined && <div className="ui-empty-box__title">{title}</div>}
            {description !== undefined && <div className="ui-empty-box__desc">{description}</div>}
            {children}
            {action !== undefined && <div className="ui-empty-box__action">{action}</div>}
        </div>
    );
}
