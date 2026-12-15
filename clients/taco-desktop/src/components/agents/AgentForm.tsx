/**
 * AgentForm — create or edit a user agent definition, stored globally
 * ($TACO_HOME/agents) or in the current workspace (<workspace>/.taco/agents).
 *
 * One dialog per runtime, picked when the agent is created and fixed after:
 * a taco agent and a Claude Code agent share almost no settings beyond the
 * name and prompt, so switching between them mid-edit would only hide fields.
 *
 * - standard: taco's own harness; inherits the parent's toolset (no tools
 *   picker yet, same as a hand-written md file without a `tools:` line).
 * - claude-code: Claude Code's tools and permission system. Empty tools =
 *   its full preset; permission mode defaults to `auto`.
 *
 * The model never sees the runtime — it delegates by agent name only.
 *
 * This file keeps the form shell, the runtime notices, and the submit path.
 * The shared fields live in AgentSharedFields, the runtime-specific fields in
 * ClaudeCodeAgentFields / CodexAgentFields / AcpAgentFields.
 */
import type { AgentRuntime, AgentScope, AgentsRuntimeStatusResult } from "@taco-ai/protocol";
import { useRef } from "react";
import { useForm } from "react-hook-form";
import { useT } from "../../i18n/useI18n.ts";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Modal } from "../ui/Modal.tsx";
import { AcpAgentFields } from "./AcpAgentFields.tsx";
import { AgentSharedFields, AgentSharedFooterFields } from "./AgentSharedFields.tsx";
import {
    type AgentFormDraft,
    type AgentFormValue,
    agentDraftToValue,
    agentFormDefaults,
} from "./agentFormDraft.ts";
import { ClaudeCodeAgentFields } from "./ClaudeCodeAgentFields.tsx";
import { CodexAgentFields } from "./CodexAgentFields.tsx";
import { CodexRuntimeNotice } from "./CodexRuntimeNotice.tsx";

export { type AgentFormValue, defaultMaxTurns } from "./agentFormDraft.ts";

export interface AgentFormProps {
    /** Which dialog to show. Edit mode passes the existing definition's runtime. */
    runtime: AgentRuntime;
    /** Edit mode: prefill from the existing definition. Undefined = create. */
    existing?: AgentFormValue;
    /** While saving, both action buttons are disabled to prevent double submits. */
    saving?: boolean;
    /** False for IM conversations, which have no project directory to hold a workspace-scoped agent. */
    hasProjectDir: boolean;
    /** Set by the pane's scope tabs to prevent writes landing in another layer. */
    fixedScope?: AgentScope;
    /** Names of global agents; saving a workspace agent under one of them shadows it. */
    shadowedTypes: ReadonlyArray<string>;
    /**
     * Directories a Claude Code agent may run in: the workspace's own first
     * (the default for a new agent, and for one saved before the field
     * existed), then its associated directories.
     */
    cwdChoices: ReadonlyArray<string>;
    /**
     * The associated directories the user granted the `agents` layer to —
     * where an `associated`-scoped definition may be stored.
     */
    associatedDirs?: ReadonlyArray<string>;
    codexRuntimeStatus?: AgentsRuntimeStatusResult | null;
    codexStatusLoading?: boolean;
    codexInstalling?: boolean;
    codexInstallError?: string | null;
    onInstallCodex?: () => void;
    onRefreshCodexRuntime?: () => void;
    /** Save errors (RPC-level) are shown in the form so the draft survives. */
    error?: string | null;
    onSave: (value: AgentFormValue) => void | Promise<void>;
    onCancel: () => void;
}

export function AgentForm(props: AgentFormProps) {
    const { t } = useT();
    const isEdit = props.existing !== undefined;
    const isCc = props.runtime === "claude-code";
    const isCodex = props.runtime === "codex";
    const isAcp = props.runtime === "acp";

    const {
        register,
        control,
        watch,
        handleSubmit,
        formState: { isValid, isSubmitting, errors },
    } = useForm<AgentFormDraft>({
        defaultValues: agentFormDefaults(
            props.existing,
            props.fixedScope,
            props.cwdChoices,
            props.associatedDirs,
        ),
        mode: "onChange",
    });
    const [
        scope,
        agentType,
        noRolePrompt,
        permissionMode,
        cwd,
        codexCwd,
        codexApprovalPolicy,
        acpCwd,
    ] = watch([
        "scope",
        "agentType",
        "noRolePrompt",
        "permissionMode",
        "cwd",
        "codexCwd",
        "codexApprovalPolicy",
        "acpCwd",
    ]);
    const submitting = useRef(false);
    const saving = props.saving || isSubmitting;
    const save = async () => {
        // isSubmitting disables the next render; the ref also covers two clicks
        // in the same event batch, before validation or onSave has completed.
        if (props.saving || submitting.current) return;
        submitting.current = true;
        try {
            await handleSubmit(async (draft) => {
                await props.onSave(agentDraftToValue(draft, props.runtime, props.existing));
            })();
        } catch {
            // The caller presents RPC failures through props.error. Keep the
            // draft available for retry even when its callback rejects.
        } finally {
            submitting.current = false;
        }
    };

    const title = isCodex
        ? isEdit
            ? t("agents.form.editCodexTitle")
            : t("agents.form.newCodexTitle")
        : isAcp
          ? isEdit
              ? t("agents.form.editAcpTitle")
              : t("agents.form.newAcpTitle")
          : isCc
            ? isEdit
                ? t("agents.form.editCcTitle")
                : t("agents.form.newCcTitle")
            : isEdit
              ? t("agents.form.editTitle")
              : t("agents.form.newTitle");

    return (
        <Modal
            open
            onClose={props.onCancel}
            dismissible={!saving}
            title={title}
            className="agent-form-modal"
            actions={
                <>
                    <Button variant="ghost" onClick={props.onCancel} disabled={saving}>
                        {t("agents.form.cancel")}
                    </Button>
                    <Button variant="primary" disabled={!isValid || saving} onClick={save}>
                        {saving ? t("agents.form.saving") : t("agents.form.save")}
                    </Button>
                </>
            }
        >
            {props.error ? <Callout tone="danger">{props.error}</Callout> : null}
            {isCc && (
                <div className="agent-form-notice agent-form-notice--warn" role="note">
                    {t("agents.form.ccCwdNotice")}
                </div>
            )}
            {isCc && (
                <ul className="agent-form-rules" aria-label={t("agents.form.ccRulesLabel")}>
                    <li>{t("agents.form.ccRuleEngine")}</li>
                    <li>{t("agents.form.ccRulePermissions")}</li>
                    <li>{t("agents.form.ccRuleContext")}</li>
                    <li>{t("agents.form.ccRuleCheckpoints")}</li>
                    <li>{t("agents.form.ccRuleAskUser")}</li>
                </ul>
            )}
            {isCodex && (
                <CodexRuntimeNotice
                    status={props.codexRuntimeStatus}
                    loading={props.codexStatusLoading}
                    installing={props.codexInstalling}
                    error={props.codexInstallError}
                    onInstall={props.onInstallCodex}
                    onRefresh={props.onRefreshCodexRuntime}
                />
            )}
            <AgentSharedFields
                control={control}
                register={register}
                errors={errors}
                scope={scope}
                agentType={agentType}
                fixedScope={props.fixedScope}
                hasProjectDir={props.hasProjectDir}
                associatedDirs={props.associatedDirs}
                shadowedTypes={props.shadowedTypes}
                existingAgentType={props.existing?.agentType}
                isAcp={isAcp}
            />
            {isCc && (
                <ClaudeCodeAgentFields
                    control={control}
                    register={register}
                    errors={errors}
                    permissionMode={permissionMode}
                    cwd={cwd}
                    cwdChoices={props.cwdChoices}
                />
            )}
            {isCodex && (
                <CodexAgentFields
                    control={control}
                    register={register}
                    codexCwd={codexCwd}
                    codexApprovalPolicy={codexApprovalPolicy}
                    cwdChoices={props.cwdChoices}
                />
            )}
            {isAcp && (
                <AcpAgentFields
                    control={control}
                    register={register}
                    errors={errors}
                    acpCwd={acpCwd}
                    cwdChoices={props.cwdChoices}
                />
            )}
            <AgentSharedFooterFields
                control={control}
                register={register}
                errors={errors}
                isCodex={isCodex}
                isAcp={isAcp}
                noRolePrompt={noRolePrompt}
            />
        </Modal>
    );
}
