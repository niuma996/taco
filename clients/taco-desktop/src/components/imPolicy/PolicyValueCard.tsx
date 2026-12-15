/**
 * PolicyValueCard — one policy field in the IM strategy editor.
 *
 * The control lists every value and tags the one the parent layer would
 * supply; picking that one means "follow the parent", so there is no separate
 * override / restore state to show. Once this layer picks a value of its own,
 * the field is badged so the override is visible.
 *
 * The group is named by `aria-label`: a legend would break out of the card's
 * border, and the label already lives in the head row.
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
