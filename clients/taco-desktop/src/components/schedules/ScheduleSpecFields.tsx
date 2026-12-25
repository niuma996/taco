import { useT, useUiLanguage } from "../../i18n/useI18n";
import { describeCron, pad2 } from "../../lib/cronFormat";
import {
    editorToSchedule,
    type IntervalUnit,
    type ScheduleEditorState,
    type SchedulePresetKind,
    switchScheduleEditorMode,
} from "../../lib/scheduleSpecDraft";
import { FormField } from "../ui/FormField";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
import { TextInput } from "../ui/TextInput";

interface ScheduleSpecFieldsProps {
    value: ScheduleEditorState;
    onChange: (next: ScheduleEditorState) => void;
    disabled?: boolean;
}

const INTERVAL_UNITS: readonly IntervalUnit[] = ["second", "minute", "hour", "day"];

export function ScheduleSpecFields({ value, onChange, disabled = false }: ScheduleSpecFieldsProps) {
    const { t } = useT();
    const lng = useUiLanguage();
    const patch = (next: Partial<ScheduleEditorState>) => onChange({ ...value, ...next });

    const weekdayFormatter = new Intl.DateTimeFormat(lng, {
        weekday: "long",
        timeZone: "UTC",
    });

    const spec = editorToSchedule(value);
    const preview = spec
        ? spec.kind === "cron"
            ? `${describeCron(spec.expr, lng, spec.tz) ?? spec.expr}${spec.tz ? ` (${spec.tz})` : ""}`
            : `${value.intervalValue} ${t(`schedules.intervalUnit.${value.intervalUnit}`)}`
        : null;

    const intervalUnits: IntervalUnit[] =
        value.intervalUnit === "ms" ? [...INTERVAL_UNITS, "ms"] : [...INTERVAL_UNITS];

    return (
        <div className="schedule-spec-fields">
            <SegmentedControl
                label={t("schedules.fieldSchedule")}
                value={value.mode}
                onValueChange={(mode) => onChange(switchScheduleEditorMode(value, mode))}
                options={(["preset", "interval", "cron"] as const).map((mode) => ({
                    value: mode,
                    label: t(`schedules.scheduleMode.${mode}`),
                    disabled,
                }))}
            />

            {value.mode === "preset" ? (
                <>
                    <SegmentedControl
                        label={t("schedules.presetKind")}
                        value={value.preset}
                        onValueChange={(preset: SchedulePresetKind) =>
                            patch({ preset, presetTouched: true })
                        }
                        options={(["hourly", "daily", "weekly"] as const).map((preset) => ({
                            value: preset,
                            label: t(`schedules.preset.${preset}`),
                            disabled,
                        }))}
                    />
                    {value.preset !== "hourly" ? (
                        <FormField label={t("schedules.presetTime")}>
                            <TextInput
                                type="time"
                                value={`${pad2(value.hour)}:${pad2(value.minute)}`}
                                disabled={disabled}
                                onChange={(event) => {
                                    const [h, m] = event.target.value.split(":").map(Number);
                                    if (Number.isInteger(h) && Number.isInteger(m)) {
                                        patch({ hour: h, minute: m, presetTouched: true });
                                    }
                                }}
                            />
                        </FormField>
                    ) : null}
                    {value.preset === "weekly" ? (
                        <FormField label={t("schedules.presetWeekday")}>
                            <Select
                                label={t("schedules.presetWeekday")}
                                value={String(value.weekday)}
                                disabled={disabled}
                                onValueChange={(next) =>
                                    patch({ weekday: Number(next), presetTouched: true })
                                }
                                options={[0, 1, 2, 3, 4, 5, 6].map((day) => ({
                                    value: String(day),
                                    label: weekdayFormatter.format(
                                        new Date(Date.UTC(2024, 0, 7 + day)),
                                    ),
                                }))}
                            />
                        </FormField>
                    ) : null}
                    {value.cronTz.trim() !== "" ? (
                        <FormField label={t("schedules.fieldCronTz")}>
                            <TextInput
                                value={value.cronTz}
                                disabled={disabled}
                                onChange={(event) => patch({ cronTz: event.target.value })}
                            />
                        </FormField>
                    ) : null}
                </>
            ) : null}

            {value.mode === "interval" ? (
                <div className="schedule-interval-row">
                    <FormField label={t("schedules.intervalValueLabel")}>
                        <TextInput
                            type="number"
                            min={1}
                            step={1}
                            value={value.intervalValue}
                            disabled={disabled}
                            onChange={(event) => patch({ intervalValue: event.target.value })}
                        />
                    </FormField>
                    <FormField label={t("schedules.intervalUnitLabel")}>
                        <Select
                            label={t("schedules.intervalUnitLabel")}
                            value={value.intervalUnit}
                            disabled={disabled}
                            onValueChange={(next) => patch({ intervalUnit: next as IntervalUnit })}
                            options={intervalUnits.map((unit) => ({
                                value: unit,
                                label: t(`schedules.intervalUnit.${unit}`),
                            }))}
                        />
                    </FormField>
                </div>
            ) : null}

            {value.mode === "cron" ? (
                <>
                    <FormField label={t("schedules.fieldCronExpr")}>
                        <TextInput
                            value={value.cronExpr}
                            disabled={disabled}
                            onChange={(event) => patch({ cronExpr: event.target.value })}
                        />
                    </FormField>
                    <FormField label={t("schedules.fieldCronTz")}>
                        <TextInput
                            value={value.cronTz}
                            disabled={disabled}
                            onChange={(event) => patch({ cronTz: event.target.value })}
                        />
                    </FormField>
                </>
            ) : null}

            <p className={`schedule-spec-preview${preview ? "" : " is-invalid"}`}>
                {preview ?? t("schedules.errorScheduleInvalid")}
            </p>
        </div>
    );
}
