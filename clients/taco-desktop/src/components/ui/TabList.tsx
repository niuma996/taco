import { Fragment, type KeyboardEvent, type ReactNode, useId } from "react";
import { Tooltip } from "./Tooltip";

export interface TabItem<T extends string> {
    value: T;
    label: string;
    icon?: ReactNode;
    trailing?: ReactNode;
    count?: number;
    disabled?: boolean;
    disabledHint?: string;
    id?: string;
    panelId?: string;
}

export interface TabListProps<T extends string> {
    label: string;
    value: T;
    items: readonly TabItem<T>[];
    onValueChange: (value: T) => void;
    variant?: "chip" | "segmented" | "underline";
    className?: string;
}

/**
 * Controlled horizontal tabs with roving activation.
 *
 * Keyboard contract:
 * - Arrow keys move focus one tab at a time, including onto a disabled tab.
 *   A disabled tab carries the reason it is disabled (`disabledHint`), and a
 *   tab that cannot take focus cannot explain itself — so disabled tabs use
 *   `aria-disabled` instead of the native `disabled` attribute, which would
 *   also stop the hint from opening on hover.
 * - Home and End jump to the first/last *activatable* tab, so they always
 *   change the value instead of landing on a tab that cannot be selected.
 * - A disabled tab never activates: Enter, Space and click are inert.
 */
export function TabList<T extends string>({
    label,
    value,
    items,
    onValueChange,
    variant = "chip",
    className,
}: TabListProps<T>) {
    const generatedId = useId();
    if (items.length === 0) return null;
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const tabs = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]"),
        );
        if (tabs.length === 0) return;
        const focused = tabs.indexOf(
            event.currentTarget.ownerDocument.activeElement as HTMLButtonElement,
        );
        const current =
            focused >= 0
                ? focused
                : Math.max(
                      0,
                      items.findIndex((item) => item.value === value),
                  );
        const activatable = items.flatMap((item, index) => (item.disabled ? [] : [index]));
        const next =
            event.key === "Home"
                ? (activatable[0] ?? 0)
                : event.key === "End"
                  ? (activatable[activatable.length - 1] ?? items.length - 1)
                  : (current + (event.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
        const nextItem = items[next];
        if (nextItem) {
            tabs[next]?.focus();
            if (!nextItem.disabled) onValueChange(nextItem.value);
        }
    };
    return (
        <div
            role="tablist"
            aria-label={label}
            className={`ui-tabs ui-tabs--${variant}${className ? ` ${className}` : ""}`}
            onKeyDown={onKeyDown}
        >
            {items.map((item) => {
                const active = item.value === value;
                const button = (
                    <button
                        type="button"
                        role="tab"
                        id={item.id ?? `${generatedId}-${item.value}`}
                        aria-selected={active}
                        aria-controls={item.panelId}
                        aria-disabled={item.disabled || undefined}
                        aria-description={item.disabledHint}
                        tabIndex={active ? 0 : -1}
                        className="ui-tabs__tab"
                        onKeyDown={(event) => {
                            if (item.disabled && (event.key === "Enter" || event.key === " ")) {
                                event.preventDefault();
                            }
                        }}
                        onClick={() => {
                            if (!item.disabled) onValueChange(item.value);
                        }}
                    >
                        {item.icon}
                        <span>{item.label}</span>
                        {item.count !== undefined && (
                            <span className="ui-tabs__count ui-tabular">{item.count}</span>
                        )}
                        {item.trailing}
                    </button>
                );
                return (
                    <Fragment key={item.value}>
                        {item.disabled && item.disabledHint ? (
                            <Tooltip label={item.disabledHint}>{button}</Tooltip>
                        ) : (
                            button
                        )}
                    </Fragment>
                );
            })}
        </div>
    );
}
