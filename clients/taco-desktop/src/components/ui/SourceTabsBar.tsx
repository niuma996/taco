/**
 * SourceTabsBar — a pane's source/layer tab strip with a description line
 * under it and an optional trailing action.
 *
 * The tabs name layers of one thing (configuration sources, memory sources);
 * the description says what the selected layer actually contains, so a tab
 * label never has to carry the whole explanation. `children` is the trailing
 * slot for a pane-level action that belongs beside the tabs.
 */

import type { ReactNode } from "react";
import { type TabItem, TabList } from "./TabList";

export interface SourceTabsBarProps<T extends string> {
    /** Accessible name of the tab strip. */
    label: string;
    value: T;
    items: readonly TabItem<T>[];
    onValueChange: (value: T) => void;
    /** Explains the selected tab; omitted leaves the line out entirely. */
    description?: ReactNode;
    /** Id for the description, so a control above the bar can point at it. */
    descriptionId?: string;
    /** Trailing action rendered at the right end of the tab row. */
    children?: ReactNode;
    className?: string;
}

export function SourceTabsBar<T extends string>({
    label,
    value,
    items,
    onValueChange,
    description,
    descriptionId,
    children,
    className,
}: SourceTabsBarProps<T>) {
    return (
        <div className={`ui-source-tabs${className ? ` ${className}` : ""}`}>
            <div className="ui-source-tabs__row">
                <TabList
                    className="ui-source-tabs__tabs"
                    label={label}
                    value={value}
                    items={items}
                    onValueChange={onValueChange}
                />
                {children}
            </div>
            {description ? (
                <div className="ui-source-tabs__description" id={descriptionId}>
                    {description}
                </div>
            ) : null}
        </div>
    );
}
