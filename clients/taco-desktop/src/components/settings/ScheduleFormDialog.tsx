/** Schedule form dialog — structured agent.invoke editor, DreamOptions editor for memory.dream, read-only legacy view. */
import type { Job } from "@taco-ai/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { type Control, Controller, useForm, useFormState } from "react-hook-form";
import { dirtyModalConfirm, useT } from "../../i18n/useI18n.ts";
import { isValidDreamDraft } from "../../lib/dreamDraft.ts";
import { sessionStrategyKey } from "../../lib/scheduleModel.ts";
import { isScheduleEditorValid } from "../../lib/scheduleSpecDraft.ts";
import { DreamOptionsFields } from "../memory/DreamOptionsFields.tsx";
import { ScheduleSpecFields } from "../schedules/ScheduleSpecFields.tsx";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { FormField } from "../ui/FormField.tsx";
import { Modal } from "../ui/Modal.tsx";
import { Select } from "../ui/Select.tsx";
import { SettingsRow, SettingsSection } from "../ui/SettingsSection.tsx";
import { Switch } from "../ui/Switch.tsx";
import { Textarea } from "../ui/Textarea.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import {
    formKindFor,
    isValidBreakerInput,
    isValidMaxRunsInput,
    jobWorkspace,
    type ScheduleDraft,
    type ScheduleSubmit,
    scheduleDefaults,
    scheduleSubmit,
} from "./scheduleFormValues";

export type { ScheduleSubmit } from "./scheduleFormValues";

export interface ScheduleFormDialogProps {
    open: boolean;
    existing?: Job;
    saving?: boolean;
    /** Workspace for a newly created job; existing jobs keep their bound workspace. */
    defaultWorkspace?: string;
    errorMessage?: string | null;
    onSave: (draft: ScheduleSubmit) => void | Promise<void>;
    onCancel: () => void;
}

const STRATEGY_VALUES = ["pin", "new"] as const;
const MAX_RUNS_MODES = ["unlimited", "once", "custom"] as const;

export function ScheduleFormDialog(props: ScheduleFormDialogProps) {
    const [identity, setIdentity] = useState({ existing: props.existing, version: 0 });
    if (identity.existing !== props.existing) {
        setIdentity({ existing: props.existing, version: identity.version + 1 });
    }
    return props.open ? <ScheduleForm key={identity.version} {...props} /> : null;
}

function ScheduleForm(props: ScheduleFormDialogProps) {
    const { t } = useT();
    const { open, existing, errorMessage, onSave, onCancel, defaultWorkspace } = props;
    const kind = formKindFor(existing);
    const isBuiltinDream = kind === "builtinDream";
    const isLegacy = kind === "legacy";
    const isEdit = existing !== undefined;
    const workspace = jobWorkspace(existing, defaultWorkspace);
    const isImWorkspace = workspace.startsWith("im://");

    const {
        register,
        control,
        handleSubmit,
        trigger,
        formState: {
            errors,
            isValid,
            isSubmitting,
            isDirty,
            dirtyFields,
            touchedFields,
            isSubmitted,
        },
    } = useForm<ScheduleDraft>({
        defaultValues: scheduleDefaults(existing),
        mode: "onChange",
    });
    const saving = props.saving || isSubmitting;
    const submitting = useRef(false);
    const active = useRef(true);
    useEffect(() => {
        active.current = true;
        void trigger();
        return () => {
            active.current = false;
        };
    }, [trigger]);

    const save = async () => {
        if (props.saving || submitting.current || !active.current || isLegacy) return;
        submitting.current = true;
        try {
            await handleSubmit(async (values) => {
                if (active.current)
                    await onSave(scheduleSubmit(values, kind, existing, defaultWorkspace));
            })();
        } catch {
            // Parent surfaces RPC errors via errorMessage and keeps the draft mounted.
        } finally {
            submitting.current = false;
        }
    };

    const title = isLegacy
        ? existing?.name || t("schedules.editTitle")
        : isEdit
          ? t("schedules.editTitle")
          : t("schedules.newTitle");

    return (
        <Modal
            open={open}
            onClose={onCancel}
            dirty={!isLegacy && !saving && isDirty}
            dirtyConfirm={dirtyModalConfirm(t)}
            title={title}
            className="schedules-modal"
            actions={
                isLegacy ? (
                    <Button variant="default" onClick={onCancel} disabled={saving}>
                        {t("schedules.closeForm")}
                    </Button>
                ) : (
                    <>
                        <Button variant="ghost" onClick={onCancel} disabled={saving}>
                            {t("schedules.actionCancel")}
                        </Button>
                        <Button variant="primary" disabled={!isValid || saving} onClick={save}>
                            {isEdit ? t("schedules.actionSave") : t("schedules.actionCreate")}
                        </Button>
                    </>
                )
            }
        >
            {isLegacy ? (
                <>
                    <Callout tone="info">{t("schedules.legacyReadOnlyHint")}</Callout>
                    <FormField label={t("schedules.columnCommand")}>
                        <TextInput value={existing?.command ?? ""} readOnly disabled />
                    </FormField>
                    <section className="schedules-prompt">
                        <pre className="ui-code-preview">
                            {existing ? JSON.stringify(existing.args, null, 2) : "{}"}
                        </pre>
                    </section>
                </>
            ) : (
                <>
                    <FormField
                        label={t("schedules.fieldName")}
                        error={
                            errors.name && (dirtyFields.name || touchedFields.name || isSubmitted)
                                ? t("schedules.errorNameRequired")
                                : undefined
                        }
                    >
                        <TextInput
                            id="schedules-form-name"
                            type="text"
                            disabled={isBuiltinDream}
                            {...register("name", { validate: (value) => Boolean(value.trim()) })}
                        />
                    </FormField>

                    {kind === "agent" ? (
                        <>
                            <div className="schedules-form-target">
                                <span>{t("schedules.detailTarget")}</span>
                                <code>{workspace}</code>
                            </div>
                            <FormField
                                label={t("schedules.detailPrompt")}
                                hint={t("schedules.fieldPromptHint")}
                                error={
                                    errors.prompt &&
                                    (dirtyFields.prompt || touchedFields.prompt || isSubmitted)
                                        ? t("schedules.errorPromptRequired")
                                        : undefined
                                }
                            >
                                <Textarea
                                    id="schedules-form-prompt"
                                    rows={4}
                                    {...register("prompt", {
                                        validate: (value) => Boolean(value.trim()),
                                    })}
                                />
                            </FormField>
                        </>
                    ) : null}

                    <Controller
                        control={control}
                        name="scheduleSpec"
                        rules={{ validate: (value) => isScheduleEditorValid(value) }}
                        render={({ field }) => (
                            <div className="schedules-form-schedule">
                                <ScheduleSpecFields
                                    value={field.value}
                                    onChange={field.onChange}
                                    disabled={saving}
                                />
                                {errors.scheduleSpec ? (
                                    <p className="ui-form-error" role="status">
                                        {t("schedules.errorScheduleInvalid")}
                                    </p>
                                ) : null}
                            </div>
                        )}
                    />

                    {kind === "agent" ? (
                        isImWorkspace ? (
                            <div className="ui-form-field">
                                <span className="ui-form-group-label">
                                    {t("schedules.detailSession")}
                                </span>
                                <p className="ui-form-hint">{t(sessionStrategyKey("reuse"))}</p>
                                <p className="ui-form-hint">
                                    {t("schedules.sessionStrategyImHint")}
                                </p>
                            </div>
                        ) : (
                            <Controller
                                control={control}
                                name="sessionStrategy"
                                render={({ field }) => (
                                    <FormField label={t("schedules.detailSession")}>
                                        <Select
                                            label={t("schedules.detailSession")}
                                            value={field.value === "new" ? "new" : "pin"}
                                            onValueChange={(next) =>
                                                field.onChange(next === "new" ? "new" : "pin")
                                            }
                                            options={STRATEGY_VALUES.map((value) => ({
                                                value,
                                                label: t(sessionStrategyKey(value)),
                                            }))}
                                            disabled={saving}
                                        />
                                    </FormField>
                                )}
                            />
                        )
                    ) : null}

                    {kind === "agent" ? (
                        <AgentAdvancedSection
                            control={control}
                            runCount={existing?.run_count ?? 0}
                            initialMaxRuns={
                                existing?.max_runs != null ? String(existing.max_runs) : ""
                            }
                            initialHasCaps={
                                existing?.max_runs != null ||
                                existing?.max_consecutive_failures != null
                            }
                            saving={saving}
                        />
                    ) : null}

                    {isBuiltinDream ? (
                        <>
                            <Callout tone="info">{t("schedules.builtinGlobalEditHint")}</Callout>
                            <Controller
                                control={control}
                                name="dream"
                                rules={{ validate: (value) => isValidDreamDraft(value) }}
                                render={({ field }) => (
                                    <DreamOptionsFields
                                        value={field.value}
                                        onChange={field.onChange}
                                        disabled={saving}
                                    />
                                )}
                            />
                            <BuiltinAdvancedSection
                                control={control}
                                runOnStartup={existing?.run_on_startup ?? false}
                                saving={saving}
                            />
                            <Callout tone="neutral">{t("schedules.builtinNote")}</Callout>
                        </>
                    ) : null}
                </>
            )}

            {errorMessage ? (
                <Callout tone="warn" role="alert">
                    {errorMessage}
                </Callout>
            ) : null}
        </Modal>
    );
}

function MaxRunsRow({
    control,
    runCount,
    initialMaxRuns,
    saving,
}: {
    control: Control<ScheduleDraft>;
    runCount: number;
    initialMaxRuns: string;
    saving: boolean;
}) {
    const { t } = useT();
    const [custom, setCustom] = useState(() => {
        const initial = initialMaxRuns.trim();
        return initial !== "" && initial !== "1";
    });
    const customInputId = useId();

    return (
        <Controller
            control={control}
            name="maxRunsInput"
            rules={{ validate: isValidMaxRunsInput }}
            render={({ field, fieldState }) => {
                const mode = custom ? "custom" : field.value.trim() === "1" ? "once" : "unlimited";
                return (
                    <SettingsRow
                        layout="stack"
                        group={t("schedules.fieldMaxRuns")}
                        title={t("schedules.fieldMaxRuns")}
                        description={
                            runCount > 0
                                ? t("schedules.maxRunsCurrentHint", {
                                      count: runCount,
                                      next: runCount + 1,
                                  })
                                : t("schedules.fieldMaxRunsHint")
                        }
                        control={
                            <div className="schedule-control-stack">
                                <Select
                                    label={t("schedules.fieldMaxRuns")}
                                    value={mode}
                                    onValueChange={(next) => {
                                        if (next === "custom") {
                                            setCustom(true);
                                            if (mode !== "custom") {
                                                field.onChange(String(Math.max(2, runCount + 1)));
                                            }
                                        } else if (next === "once") {
                                            setCustom(false);
                                            field.onChange("1");
                                        } else {
                                            setCustom(false);
                                            field.onChange("");
                                        }
                                    }}
                                    options={MAX_RUNS_MODES.map((value) => ({
                                        value,
                                        label: t(`schedules.maxRunsMode.${value}`),
                                    }))}
                                    disabled={saving}
                                />
                                {mode === "custom" ? (
                                    <TextInput
                                        id={customInputId}
                                        type="number"
                                        min={1}
                                        aria-label={t("schedules.fieldMaxRunsCustom")}
                                        value={field.value}
                                        onChange={(event) => field.onChange(event.target.value)}
                                        onBlur={field.onBlur}
                                        disabled={saving}
                                    />
                                ) : null}
                                {fieldState.invalid ? (
                                    <p className="ui-form-error" role="status">
                                        {t("schedules.errorMaxRuns")}
                                    </p>
                                ) : null}
                            </div>
                        }
                    />
                );
            }}
        />
    );
}

function AgentAdvancedSection({
    control,
    runCount,
    initialMaxRuns,
    initialHasCaps,
    saving,
}: {
    control: Control<ScheduleDraft>;
    runCount: number;
    initialMaxRuns: string;
    initialHasCaps: boolean;
    saving: boolean;
}) {
    const { t } = useT();
    const [open, setOpen] = useState(initialHasCaps);
    const { errors } = useFormState({
        control,
        name: ["maxRunsInput", "maxConsecutiveFailuresInput"],
    });
    const visible = open || Boolean(errors.maxRunsInput || errors.maxConsecutiveFailuresInput);
    const enabledId = useId();
    const runOnStartupId = useId();
    const breakerId = useId();

    return (
        <SettingsSection
            title={t("schedules.advancedTitle")}
            action={
                <Button
                    variant="ghost"
                    size="sm"
                    aria-expanded={visible}
                    onClick={() => setOpen((value) => !value)}
                >
                    {t(visible ? "schedules.advancedCollapse" : "schedules.advancedExpand")}
                </Button>
            }
        >
            <div className="schedule-advanced-rows" hidden={!visible}>
                <SettingsRow
                    title={t("schedules.fieldEnabled")}
                    labelFor={enabledId}
                    description={t("schedules.fieldEnabledHint")}
                    control={
                        <Controller
                            control={control}
                            name="enabled"
                            render={({ field }) => (
                                <Switch
                                    id={enabledId}
                                    checked={field.value}
                                    onChange={field.onChange}
                                    onBlur={field.onBlur}
                                    disabled={saving}
                                    label={t("schedules.fieldEnabled")}
                                />
                            )}
                        />
                    }
                />
                <SettingsRow
                    title={t("schedules.fieldRunOnStartup")}
                    labelFor={runOnStartupId}
                    control={
                        <Controller
                            control={control}
                            name="run_on_startup"
                            render={({ field }) => (
                                <Switch
                                    id={runOnStartupId}
                                    checked={field.value}
                                    onChange={field.onChange}
                                    onBlur={field.onBlur}
                                    disabled={saving}
                                    label={t("schedules.fieldRunOnStartup")}
                                />
                            )}
                        />
                    }
                />
                <MaxRunsRow
                    control={control}
                    runCount={runCount}
                    initialMaxRuns={initialMaxRuns}
                    saving={saving}
                />
                <Controller
                    control={control}
                    name="maxConsecutiveFailuresInput"
                    rules={{ validate: isValidBreakerInput }}
                    render={({ field, fieldState }) => (
                        <SettingsRow
                            layout="stack"
                            title={t("schedules.fieldBreaker")}
                            labelFor={breakerId}
                            control={
                                <div className="schedule-control-stack">
                                    <TextInput
                                        id={breakerId}
                                        type="number"
                                        min={0}
                                        value={field.value}
                                        onChange={(event) => field.onChange(event.target.value)}
                                        onBlur={field.onBlur}
                                        disabled={saving}
                                    />
                                    {fieldState.invalid ? (
                                        <p className="ui-form-error" role="status">
                                            {t("schedules.errorBreaker")}
                                        </p>
                                    ) : null}
                                </div>
                            }
                        />
                    )}
                />
            </div>
        </SettingsSection>
    );
}

function BuiltinAdvancedSection({
    control,
    runOnStartup,
    saving,
}: {
    control: Control<ScheduleDraft>;
    runOnStartup: boolean;
    saving: boolean;
}) {
    const { t } = useT();
    const enabledId = useId();
    const runOnStartupId = useId();

    return (
        <SettingsSection title={t("schedules.fieldOptions")}>
            <SettingsRow
                title={t("schedules.fieldEnabled")}
                labelFor={enabledId}
                description={t("schedules.fieldEnabledHint")}
                control={
                    <Controller
                        control={control}
                        name="enabled"
                        render={({ field }) => (
                            <Switch
                                id={enabledId}
                                checked={field.value}
                                onChange={field.onChange}
                                onBlur={field.onBlur}
                                disabled={saving}
                                label={t("schedules.fieldEnabled")}
                            />
                        )}
                    />
                }
            />
            <SettingsRow
                title={t("schedules.fieldRunOnStartup")}
                labelFor={runOnStartupId}
                control={
                    <Switch
                        id={runOnStartupId}
                        checked={runOnStartup}
                        onChange={() => {}}
                        disabled
                        label={t("schedules.fieldRunOnStartup")}
                    />
                }
            />
        </SettingsSection>
    );
}
