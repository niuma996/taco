/**
 * CodexAgentFields — the Codex runtime section of the agent form: run
 * directory, model, sandbox mode, and approval policy.
 */
import type { CodexApprovalPolicy, CodexSandboxMode } from "@taco-ai/protocol";
import { type Control, Controller, type UseFormRegister } from "react-hook-form";
import { useT } from "../../i18n/useI18n.ts";
import { FormField } from "../ui/FormField.tsx";
import { Select } from "../ui/Select.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import { AgentCwdSelectField } from "./AgentCwdSelectField.tsx";
import type { AgentFormDraft } from "./agentFormDraft.ts";

const CODEX_SANDBOXES: ReadonlyArray<CodexSandboxMode> = [
    "read-only",
    "workspace-write",
    "danger-full-access",
];
const CODEX_APPROVALS: ReadonlyArray<CodexApprovalPolicy> = [
    "untrusted",
    "on-failure",
    "on-request",
    "never",
];

export interface CodexAgentFieldsProps {
    control: Control<AgentFormDraft>;
    register: UseFormRegister<AgentFormDraft>;
    /** The selected run directory. */
    codexCwd: string;
    /** The selected approval policy — decides whether the notice is shown. */
    codexApprovalPolicy: CodexApprovalPolicy;
    /** Directories the workspace offers. */
    cwdChoices: ReadonlyArray<string>;
}

export function CodexAgentFields(props: CodexAgentFieldsProps) {
    const { t } = useT();
    return (
        <section className="agent-form-section" aria-labelledby="codex-engine-title">
            <div className="agent-form-section-head">
                <h3 className="agent-form-section-title" id="codex-engine-title">
                    {t("agents.form.codexEngineTitle")}
                </h3>
                <p className="agent-form-section-hint">{t("agents.form.codexEngineHint")}</p>
            </div>
            <div className="agent-form-grid">
                <AgentCwdSelectField
                    control={props.control}
                    name="codexCwd"
                    labelKey="agents.form.codexCwd"
                    hintKey="agents.form.codexCwdHint"
                    badgeKey="agents.form.codexCwdWorkspace"
                    value={props.codexCwd}
                    cwdChoices={props.cwdChoices}
                    className="agent-form-grid-full"
                />
                <FormField
                    label={t("agents.form.codexModel")}
                    hint={t("agents.form.codexModelHint")}
                >
                    <TextInput
                        {...props.register("codexModel", {
                            validate: (value) => value.trim().length <= 256,
                        })}
                        maxLength={256}
                        placeholder={t("agents.form.codexModelPlaceholder")}
                    />
                </FormField>
                <Controller
                    control={props.control}
                    name="codexSandbox"
                    render={({ field }) => (
                        <FormField
                            label={t("agents.form.codexSandbox")}
                            hint={t("agents.form.codexSandboxHint")}
                        >
                            <Select
                                value={field.value}
                                onValueChange={field.onChange}
                                options={CODEX_SANDBOXES.map((value) => ({
                                    value,
                                    label: t(`agents.form.codexSandboxMode.${value}`),
                                }))}
                                label={t("agents.form.codexSandbox")}
                            />
                        </FormField>
                    )}
                />
                <Controller
                    control={props.control}
                    name="codexApprovalPolicy"
                    render={({ field }) => (
                        <FormField
                            className="agent-form-grid-full"
                            label={t("agents.form.codexApproval")}
                            hint={t("agents.form.codexApprovalHint")}
                        >
                            <Select
                                value={field.value}
                                onValueChange={field.onChange}
                                options={CODEX_APPROVALS.map((value) => ({
                                    value,
                                    label: t(`agents.form.codexApprovalMode.${value}`),
                                }))}
                                label={t("agents.form.codexApproval")}
                            />
                        </FormField>
                    )}
                />
            </div>
            {props.codexApprovalPolicy !== "never" && (
                <div className="agent-form-notice agent-form-notice--warn" role="note">
                    {t("agents.form.codexApprovalNotice")}
                </div>
            )}
            <ul
                className="agent-form-rules agent-form-rules--plain"
                aria-label={t("agents.form.codexRulesLabel")}
            >
                <li>{t("agents.form.codexRuleEngine")}</li>
                <li>{t("agents.form.codexRuleContext")}</li>
                <li>{t("agents.form.codexRuleDelivery")}</li>
                <li>{t("agents.form.codexRuleAuth")}</li>
            </ul>
        </section>
    );
}
