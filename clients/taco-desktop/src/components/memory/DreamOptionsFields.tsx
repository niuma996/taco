import { useId } from "react";
import { useT } from "../../i18n/useI18n";
import {
    DREAM_NUMBER_FIELDS,
    type DreamOptionsDraft,
    validateDreamDraft,
} from "../../lib/dreamDraft";
import { FormField } from "../ui/FormField";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { TextInput } from "../ui/TextInput";

interface DreamOptionsFieldsProps {
    value: DreamOptionsDraft;
    onChange: (next: DreamOptionsDraft) => void;
    disabled?: boolean;
}

export function DreamOptionsFields({ value, onChange, disabled = false }: DreamOptionsFieldsProps) {
    const { t } = useT();
    const cleanupId = useId();
    const errors = validateDreamDraft(value);

    return (
        <div className="dream-options-fields">
            {DREAM_NUMBER_FIELDS.map(({ name, min, max }) => (
                <FormField
                    key={name}
                    label={t(`memory.dream.${name}`)}
                    error={errors[name] ? t("memory.dream.invalidNumber", { min, max }) : undefined}
                >
                    <TextInput
                        type="number"
                        step={1}
                        min={min}
                        max={max}
                        value={value[name]}
                        disabled={disabled}
                        onChange={(event) => onChange({ ...value, [name]: event.target.value })}
                    />
                </FormField>
            ))}
            <div className="memory-dream-settings-check">
                <label id={`${cleanupId}-label`} htmlFor={cleanupId}>
                    {t("memory.dream.archiveCleanup")}
                </label>
                <Switch
                    id={cleanupId}
                    labelledBy={`${cleanupId}-label`}
                    checked={value.archiveCleanupEnabled}
                    disabled={disabled}
                    onChange={(checked) => onChange({ ...value, archiveCleanupEnabled: checked })}
                />
            </div>
            <FormField label={t("memory.dream.archiveRetention")}>
                <Select
                    label={t("memory.dream.archiveRetention")}
                    value={value.archiveRetentionDays}
                    disabled={disabled || !value.archiveCleanupEnabled}
                    onValueChange={(next) => onChange({ ...value, archiveRetentionDays: next })}
                    options={[
                        { value: "7", label: t("memory.dream.archiveRetention7") },
                        { value: "30", label: t("memory.dream.archiveRetention30") },
                        { value: "90", label: t("memory.dream.archiveRetention90") },
                    ]}
                />
            </FormField>
        </div>
    );
}
