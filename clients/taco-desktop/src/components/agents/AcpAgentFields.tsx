/**
 * AcpAgentFields — the ACP runtime section of the agent form: the command to
 * spawn, its arguments and environment, the run directory, the model, and the
 * permission profile.
 */
import type { AcpPermissionProfile } from "@taco-ai/protocol";
import { type Control, Controller, type FieldErrors, type UseFormRegister } from "react-hook-form";
import { useT } from "../../i18n/useI18n.ts";
import { FormField } from "../ui/FormField.tsx";
import { Select } from "../ui/Select.tsx";
import { Textarea } from "../ui/Textarea.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import { AgentCwdSelectField } from "./AgentCwdSelectField.tsx";
import { type AgentFormDraft, isValidAcpEnv } from "./agentFormDraft.ts";

const ACP_PERMISSIONS: ReadonlyArray<AcpPermissionProfile> = [
    "read-only",
    "workspace-write",
    "danger-full-access",
];

export interface AcpAgentFieldsProps {
    control: Control<AgentFormDraft>;
    register: UseFormRegister<AgentFormDraft>;
    errors: FieldErrors<AgentFormDraft>;
    /** The selected run directory. */
    acpCwd: string;
    /** Directories the workspace offers. */
    cwdChoices: ReadonlyArray<string>;
}

export function AcpAgentFields(props: AcpAgentFieldsProps) {
    const { t } = useT();
    return (
        <section className="agent-form-section" aria-labelledby="acp-engine-title">
            <div className="agent-form-section-head">
                <h3 className="agent-form-section-title" id="acp-engine-title">
                    {t("agents.form.acpEngineTitle")}
                </h3>
                <p className="agent-form-section-hint">{t("agents.form.acpEngineHint")}</p>
            </div>
            <div className="agent-form-grid">
                <FormField
                    className="agent-form-grid-full"
                    label={t("agents.form.acpCommand")}
                    hint={t("agents.form.acpCommandHint")}
                    error={props.errors.acpCommand?.message}
                >
                    <TextInput
                        {...props.register("acpCommand", {
                            validate: (value) =>
                                value.trim() !== "" || t("agents.form.acpCommandRequired"),
                        })}
                        maxLength={512}
                        placeholder="your-agent"
                    />
                </FormField>
                <FormField label={t("agents.form.acpArgs")} hint={t("agents.form.acpArgsHint")}>
                    <Textarea
                        {...props.register("acpArgs")}
                        rows={2}
                        maxLength={4096}
                        placeholder="--acp"
                    />
                </FormField>
                <FormField
                    label={t("agents.form.acpEnv")}
                    hint={t("agents.form.acpEnvHint")}
                    error={props.errors.acpEnv?.message}
                >
                    <Textarea
                        {...props.register("acpEnv", {
                            validate: (value) =>
                                isValidAcpEnv(value) || t("agents.form.acpEnvInvalid"),
                        })}
                        rows={2}
                        maxLength={4096}
                        placeholder="API_KEY=…"
                    />
                </FormField>
                <AgentCwdSelectField
                    control={props.control}
                    name="acpCwd"
                    labelKey="agents.form.acpCwd"
                    hintKey="agents.form.acpCwdHint"
                    badgeKey="agents.form.acpCwdWorkspace"
                    value={props.acpCwd}
                    cwdChoices={props.cwdChoices}
                />
                <FormField label={t("agents.form.acpModel")} hint={t("agents.form.acpModelHint")}>
                    <TextInput
                        {...props.register("acpModel", {
                            validate: (value) => value.trim().length <= 256,
                        })}
                        maxLength={256}
                    />
                </FormField>
                <Controller
                    control={props.control}
                    name="acpPermissions"
                    render={({ field }) => (
                        <FormField
                            className="agent-form-grid-full"
                            label={t("agents.form.acpPermissions")}
                            hint={t("agents.form.acpPermissionsHint")}
                        >
                            <Select
                                value={field.value}
                                onValueChange={field.onChange}
                                options={ACP_PERMISSIONS.map((value) => ({
                                    value,
                                    label: t(`agents.form.acpPermissionsMode.${value}`),
                                }))}
                                label={t("agents.form.acpPermissions")}
                            />
                        </FormField>
                    )}
                />
            </div>
            <ul
                className="agent-form-rules agent-form-rules--plain"
                aria-label={t("agents.form.acpRulesLabel")}
            >
                <li>{t("agents.form.acpRuleGlobal")}</li>
                <li>{t("agents.form.acpRuleBoundary")}</li>
                <li>{t("agents.form.acpRuleContext")}</li>
                <li>{t("agents.form.acpRuleDelivery")}</li>
            </ul>
        </section>
    );
}
