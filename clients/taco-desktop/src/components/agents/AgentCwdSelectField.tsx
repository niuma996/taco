/**
 * AgentCwdSelectField — the run-directory picker shared by the Claude Code,
 * Codex and ACP dialogs. The three differ only in the draft field they write
 * to, their i18n keys, and the grid class the Codex variant needs.
 */
import { type Control, Controller } from "react-hook-form";
import { useT } from "../../i18n/useI18n.ts";
import { FormField } from "../ui/FormField.tsx";
import { Select } from "../ui/Select.tsx";
import type { AgentFormDraft } from "./agentFormDraft.ts";

export interface AgentCwdSelectFieldProps {
    control: Control<AgentFormDraft>;
    /** The draft field this picker writes to. */
    name: "cwd" | "codexCwd" | "acpCwd";
    /** i18n key of the field label; also the picker's accessible name. */
    labelKey: string;
    /** i18n key of the hint under the label. */
    hintKey: string;
    /** i18n key of the badge marking the workspace's own directory. */
    badgeKey: string;
    /** The currently selected directory; prepended to the list when unknown. */
    value: string;
    /** Directories the workspace offers. */
    cwdChoices: ReadonlyArray<string>;
    className?: string;
}

export function AgentCwdSelectField(props: AgentCwdSelectFieldProps) {
    const { t } = useT();
    const label = t(props.labelKey);
    // A directory saved from another workspace is kept as a choice so editing
    // other fields here does not silently move the agent.
    const options =
        props.value !== "" && !props.cwdChoices.includes(props.value)
            ? [props.value, ...props.cwdChoices]
            : props.cwdChoices;
    return (
        <Controller
            control={props.control}
            name={props.name}
            render={({ field }) => (
                <FormField className={props.className} label={label} hint={t(props.hintKey)}>
                    <Select
                        value={field.value}
                        onValueChange={field.onChange}
                        options={options.map((dir, i) => ({
                            value: dir,
                            label: dir,
                            ...(dir === props.cwdChoices[0] && i === options.indexOf(dir)
                                ? { badge: t(props.badgeKey) }
                                : {}),
                        }))}
                        disabled={options.length === 0}
                        label={label}
                    />
                </FormField>
            )}
        />
    );
}
