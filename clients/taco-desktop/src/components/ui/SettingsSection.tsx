/**
 * SettingsSection & SettingsRow — unified tonal settings group container
 * matching DESIGN.md (`--bg-tonal`, `--r-lg`, 1px `--border-soft` row seams).
 */
import type { ReactNode } from "react";

export interface SettingsSectionProps {
    title?: ReactNode;
    action?: ReactNode;
    /** Bare sections keep the shared heading but let their children own the surface. */
    variant?: "tonal" | "bare";
    /**
     * Accessible name for the section when it labels a cluster of controls.
     * The section then carries `role="group"`, so a screen reader announces
     * the cluster by its label instead of reading each control on its own.
     */
    group?: string;
    className?: string;
    children: ReactNode;
}

export function SettingsSection({
    title,
    action,
    variant = "tonal",
    group,
    className,
    children,
}: SettingsSectionProps) {
    const classes = [
        "ui-settings-section",
        variant === "bare" && "ui-settings-section--bare",
        className,
    ]
        .filter(Boolean)
        .join(" ");
    return (
        <section className={classes} role={group ? "group" : undefined} aria-label={group}>
            {(title !== undefined || action !== undefined) && (
                <div className="ui-settings-section__head">
                    {title !== undefined && <h3 className="ui-settings-section__title">{title}</h3>}
                    {action !== undefined && (
                        <div className="ui-settings-section__action">{action}</div>
                    )}
                </div>
            )}
            {variant === "bare" ? (
                children
            ) : (
                <div className="ui-settings-section__body">{children}</div>
            )}
        </section>
    );
}

export interface SettingsRowProps {
    title: ReactNode;
    description?: ReactNode;
    control?: ReactNode;
    align?: "center" | "start";
    /** "row" puts the control beside the label; "stack" puts it below. */
    layout?: "row" | "stack";
    /**
     * Accessible name for the row when it labels a cluster of controls.
     * The row then carries `role="group"`, so a screen reader announces the
     * cluster by its label instead of reading each control on its own.
     */
    group?: string;
    /**
     * Id of the control this row labels. When set, the title renders as a
     * `<label for=...>` so clicking the visible title activates the control.
     */
    labelFor?: string;
    className?: string;
    children?: ReactNode;
}

export function SettingsRow({
    title,
    description,
    control,
    align = "center",
    layout = "row",
    group,
    labelFor,
    className,
    children,
}: SettingsRowProps) {
    const classes = [
        "ui-settings-row",
        align === "start" && "ui-settings-row--start",
        layout === "stack" && "ui-settings-row--stack",
        className,
    ]
        .filter(Boolean)
        .join(" ");
    return (
        <div className={classes} role={group ? "group" : undefined} aria-label={group}>
            <div className="ui-settings-row__info">
                {labelFor !== undefined ? (
                    <label className="ui-settings-row__title" htmlFor={labelFor}>
                        {title}
                    </label>
                ) : (
                    <div className="ui-settings-row__title">{title}</div>
                )}
                {description !== undefined && (
                    <div className="ui-settings-row__desc">{description}</div>
                )}
                {children}
            </div>
            {control !== undefined && <div className="ui-settings-row__control">{control}</div>}
        </div>
    );
}
