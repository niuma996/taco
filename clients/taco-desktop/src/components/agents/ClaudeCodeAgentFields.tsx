/**
 * ClaudeCodeAgentFields — the Claude Code runtime section of the agent form:
 * run directory, tool list, and permission mode.
 */
import { AGENT_TOOL_NAME_PATTERN, type ClaudeCodePermissionMode } from "@taco-ai/protocol";
import { type Control, Controller, type FieldErrors, type UseFormRegister } from "react-hook-form";
import { useT } from "../../i18n/useI18n.ts";
import { FormField } from "../ui/FormField.tsx";
import { Select } from "../ui/Select.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import { AgentCwdSelectField } from "./AgentCwdSelectField.tsx";
import { type AgentFormDraft, parseAgentTools } from "./agentFormDraft.ts";

/** Never available to a subagent: it would open a prompt no one can answer. */
const BLOCKED_CC_TOOLS = new Set(["AskUserQuestion"]);

const PERMISSION_MODES: ReadonlyArray<ClaudeCodePermissionMode> = [
    "auto",
    "default",
    "acceptEdits",
    "plan",
    "dontAsk",
    "bypassPermissions",
    "inherit",
];

export interface ClaudeCodeAgentFieldsProps {
    control: Control<AgentFormDraft>;
    register: UseFormRegister<AgentFormDraft>;
    errors: FieldErrors<AgentFormDraft>;
    /** The selected permission mode — drives the hint and the bypass notice. */
    permissionMode: ClaudeCodePermissionMode;
    /** The selected run directory. */
    cwd: string;
    /** Directories the workspace offers. */
    cwdChoices: ReadonlyArray<string>;
}

export function ClaudeCodeAgentFields(props: ClaudeCodeAgentFieldsProps) {
    const { t } = useT();
    return (
        <>
            <AgentCwdSelectField
                control={props.control}
                name="cwd"
                labelKey="agents.form.ccCwd"
                hintKey="agents.form.ccCwdHint"
                badgeKey="agents.form.ccCwdWorkspace"
                value={props.cwd}
                cwdChoices={props.cwdChoices}
            />
            <FormField
                label={t("agents.form.ccTools")}
                hint={t("agents.form.ccToolsHint")}
                error={props.errors.tools?.message}
            >
                <TextInput
                    {...props.register("tools", {
                        validate: (value) => {
                            const names = parseAgentTools(value);
                            const blocked = names?.find((name) => BLOCKED_CC_TOOLS.has(name));
                            if (blocked !== undefined)
                                return t("agents.form.ccToolBlocked", { tool: blocked });
                            return (
                                !names?.some((name) => !AGENT_TOOL_NAME_PATTERN.test(name)) ||
                                t("agents.form.ccToolsInvalid")
                            );
                        },
                    })}
                    placeholder="Read, Grep, Glob, Edit, Bash"
                />
            </FormField>
            <Controller
                control={props.control}
                name="permissionMode"
                render={({ field }) => (
                    <FormField
                        label={t("agents.form.ccPermissionMode")}
                        hint={t(`agents.form.ccMode.${props.permissionMode}Hint`)}
                    >
                        <Select
                            value={field.value}
                            onValueChange={field.onChange}
                            options={PERMISSION_MODES.map((m) => ({
                                value: m,
                                label: t(`agents.form.ccMode.${m}`),
                            }))}
                            label={t("agents.form.ccPermissionMode")}
                        />
                    </FormField>
                )}
            />
            {props.permissionMode === "bypassPermissions" && (
                <div className="agent-form-notice agent-form-notice--warn" role="note">
                    {t("agents.form.ccBypassImNotice")}
                </div>
            )}
        </>
    );
}
