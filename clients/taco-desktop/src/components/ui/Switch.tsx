/**
 * Switch — shared on/off toggle wrapping @radix-ui/react-switch (brand-orange track/thumb, Radix switch role, aria-checked, Space key handling).
 * Controlled state + onChange. Use label for accessible name or labelledBy pointing to visible text (never both, avoiding duplicate announcement).
 */
import * as SwitchPrimitive from "@radix-ui/react-switch";
import type { ComponentPropsWithoutRef } from "react";

type SwitchName = { label: string; labelledBy?: never } | { labelledBy: string; label?: never };

export type SwitchProps = Omit<
    ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>,
    "onCheckedChange" | "onChange" | "aria-label" | "aria-labelledby"
> &
    SwitchName & {
        onChange: (next: boolean) => void;
    };

export function Switch(props: SwitchProps) {
    const { label, labelledBy, onChange, ...rest } = props;
    return (
        <SwitchPrimitive.Root
            {...rest}
            className="ui-switch"
            aria-label={labelledBy === undefined ? label : undefined}
            aria-labelledby={labelledBy}
            onCheckedChange={onChange}
        >
            <SwitchPrimitive.Thumb className="ui-switch-thumb" />
        </SwitchPrimitive.Root>
    );
}
