/**
 * AgentSharedFields — the fields every agent runtime shows: scope (when the
 * pane does not pin it), the associated-directory picker, the name, the
 * description, and when-to-use. Rendered as a fragment so the dialog's DOM
 * order is unchanged by the split.
 *
 * AgentSharedFooterFields holds the turn budget, timeout, and prompt fields
 * that come after the runtime-specific sections.
 */
import { AGENT_TYPE_PATTERN, type AgentScope } from "@taco-ai/protocol";
import { type Control, Controller, type FieldErrors, type UseFormRegister } from "react-hook-form";
import { useT } from "../../i18n/useI18n.ts";
import { FormField } from "../ui/FormField.tsx";
import { Select } from "../ui/Select.tsx";
import { Switch } from "../ui/Switch.tsx";
import { Textarea } from "../ui/Textarea.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import { type AgentFormDraft, isExactAgentInteger } from "./agentFormDraft.ts";

const SCOPES: ReadonlyArray<AgentScope> = ["global", "workspace", "associated"];

export interface AgentSharedFieldsProps {
    control: Control<AgentFormDraft>;
    register: UseFormRegister<AgentFormDraft>;
    errors: FieldErrors<AgentFormDraft>;
    /** The selected scope — drives the hint and the associated-directory picker. */
    scope: AgentScope;
    /** The current name draft, for the shadow check. */
    agentType: string;
    /** Set by the pane's scope tabs to prevent writes landing in another layer. */
    fixedScope?: AgentScope;
    /** False for IM conversations, which have no project directory to hold a workspace-scoped agent. */
    hasProjectDir: boolean;
    /** The associated directories the user granted the `agents` layer to. */
    associatedDirs?: ReadonlyArray<string>;
    /** Names of global agents; saving a workspace agent under one of them shadows it. */
    shadowedTypes: ReadonlyArray<string>;
    /** The existing definition's name, so moving it to the workspace is not a shadow. */
    existingAgentType?: string;
    /** The ACP runtime has no scope picker and never shadows a global agent. */
    isAcp: boolean;
}

export function AgentSharedFields(props: AgentSharedFieldsProps) {
    const { t } = useT();
    // The associated layer only exists when a directory was granted it.
    const scopeOptions: ReadonlyArray<AgentScope> =
        props.associatedDirs && props.associatedDirs.length > 0
            ? SCOPES
            : SCOPES.filter((value) => value !== "associated");
    const trimmedType = props.agentType.trim();
    // Moving a global agent to the workspace under its own name is a move, not a shadow.
    const shadowsGlobal =
        !props.isAcp &&
        props.scope === "workspace" &&
        trimmedType !== props.existingAgentType &&
        props.shadowedTypes.includes(trimmedType);
    return (
        <>
            {props.fixedScope === undefined && !props.isAcp && (
                <Controller
                    control={props.control}
                    name="scope"
                    render={({ field }) => (
                        <FormField
                            label={t("agents.form.scope")}
                            hint={t(
                                props.scope === "global"
                                    ? "agents.form.scopeGlobalHint"
                                    : props.scope === "associated"
                                      ? "agents.form.scopeAssociatedHint"
                                      : "agents.form.scopeWorkspaceHint",
                            )}
                        >
                            <Select
                                value={field.value}
                                onValueChange={field.onChange}
                                options={scopeOptions.map((value) => ({
                                    value,
                                    label: t(`agents.scope.${value}`),
                                }))}
                                disabled={!props.hasProjectDir}
                                label={t("agents.form.scope")}
                            />
                        </FormField>
                    )}
                />
            )}
            {!props.isAcp && props.scope === "associated" && (
                <Controller
                    control={props.control}
                    name="dir"
                    render={({ field }) => (
                        <FormField
                            label={t("agents.form.associatedDir")}
                            hint={t("agents.form.associatedDirHint")}
                        >
                            <Select
                                value={field.value}
                                onValueChange={field.onChange}
                                options={(props.associatedDirs ?? []).map((value) => ({
                                    value,
                                    label: value,
                                }))}
                                label={t("agents.form.associatedDir")}
                            />
                        </FormField>
                    )}
                />
            )}
            {shadowsGlobal && (
                <div className="agent-form-notice">{t("agents.form.shadowsGlobal")}</div>
            )}
            <div className="agent-form-grid">
                <FormField
                    label={t("agents.form.name")}
                    hint={t("agents.form.nameHint")}
                    error={trimmedType !== "" ? props.errors.agentType?.message : undefined}
                >
                    <TextInput
                        {...props.register("agentType", {
                            validate: (value) =>
                                AGENT_TYPE_PATTERN.test(value.trim()) ||
                                t("agents.form.nameInvalid"),
                        })}
                        placeholder="code-reviewer"
                    />
                </FormField>
                <FormField label={t("agents.form.description")}>
                    <TextInput
                        {...props.register("description", {
                            validate: (value) => value.trim() !== "" && value.trim().length <= 1024,
                        })}
                        maxLength={1024}
                    />
                </FormField>
            </div>
            <FormField label={t("agents.form.whenToUse")}>
                <TextInput
                    {...props.register("whenToUse", {
                        validate: (value) => value.trim().length <= 2048,
                    })}
                    maxLength={2048}
                />
            </FormField>
        </>
    );
}

export interface AgentSharedFooterFieldsProps {
    control: Control<AgentFormDraft>;
    register: UseFormRegister<AgentFormDraft>;
    errors: FieldErrors<AgentFormDraft>;
    isCodex: boolean;
    isAcp: boolean;
    /** The "no role body" switch, which disables the prompt textarea. */
    noRolePrompt: boolean;
}

export function AgentSharedFooterFields(props: AgentSharedFooterFieldsProps) {
    const { t } = useT();
    const maxTurnsField = props.register("maxTurns", {
        validate: (value) => isExactAgentInteger(value, 500) || t("agents.form.maxTurnsInvalid"),
    });
    return (
        <>
            {(props.isCodex || props.isAcp) && <input type="hidden" {...maxTurnsField} />}
            {!props.isCodex && !props.isAcp && (
                <FormField label={t("agents.form.maxTurns")} error={props.errors.maxTurns?.message}>
                    <TextInput {...maxTurnsField} inputMode="numeric" />
                </FormField>
            )}
            <FormField
                label={t("agents.form.timeoutMinutes")}
                hint={t("agents.form.timeoutMinutesHint")}
                error={props.errors.timeoutMinutes?.message}
            >
                <TextInput
                    {...props.register("timeoutMinutes", {
                        validate: (value) =>
                            value.trim() === "" ||
                            isExactAgentInteger(value, 600) ||
                            t("agents.form.timeoutMinutesInvalid"),
                    })}
                    inputMode="numeric"
                    placeholder={t("agents.form.timeoutMinutesAuto")}
                />
            </FormField>
            <FormField
                label={t("agents.form.systemPrompt")}
                hint={t("agents.form.systemPromptHint")}
                action={
                    <span className="agent-form-no-role">
                        <Controller
                            control={props.control}
                            name="noRolePrompt"
                            rules={{ deps: "systemPrompt" }}
                            render={({ field }) => (
                                <Switch
                                    checked={field.value}
                                    onChange={field.onChange}
                                    onBlur={field.onBlur}
                                    label={t("agents.form.noRolePrompt")}
                                />
                            )}
                        />
                        {t("agents.form.noRolePrompt")}
                    </span>
                }
            >
                <Textarea
                    {...props.register("systemPrompt", {
                        validate: (value, draft) =>
                            (draft.noRolePrompt || value.trim() !== "") &&
                            value.trim().length <= 65536,
                    })}
                    className="agent-form-prompt-textarea"
                    rows={12}
                    maxLength={65536}
                    disabled={props.noRolePrompt}
                />
            </FormField>
        </>
    );
}
