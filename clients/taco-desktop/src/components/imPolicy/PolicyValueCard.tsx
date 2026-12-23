/**
 * PolicyValueCard — one IM policy field control listing values with the parent's choice tagged.
 * Picking the parent's value follows it (no separate override state); custom picks badge as override. Group labelled by aria-label in head row.
 */

import type { ReactNode } from "react";
import { useT } from "../../i18n/useI18n.ts";
import { Badge } from "../ui/Badge.tsx";
import { SettingsRow } from "../ui/SettingsSection.tsx";

export interface PolicyValueCardProps {
    label: string;
    /** True when the current layer sets a value of its own. */
    overridden: boolean;
    /** "stack" puts the control under the label; "row" puts it beside it. */
    layout?: "row" | "stack";
    /** Secondary text under the label. */
    description?: ReactNode;
    /** Extra class on the row, e.g. a feature-specific modifier. */
    className?: string;
    children: ReactNode;
}

export function PolicyValueCard(props: PolicyValueCardProps): React.ReactElement {
    const { label, overridden, layout = "stack", description, className, children } = props;
    const { t } = useT();
    return (
        <SettingsRow
            group={label}
            layout={layout}
            className={className}
            title={
                <span className="im-policy-field-title">
                    <span className="im-policy-field-label">{label}</span>
                    {overridden && (
                        <Badge tone="accent" size="xs">
                            {t("imPolicy.overridden")}
                        </Badge>
                    )}
                </span>
            }
            description={description}
            control={children}
        />
    );
}
