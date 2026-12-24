import {
    type BotsCreateParams,
    type BotTemplateSummary,
    type BotToolsPolicy,
    type BotUnattendedPolicy,
    DEFAULT_BOT_TOOLS_POLICY,
} from "@taco-ai/protocol";
import { useEffect, useState } from "react";
import { useT } from "../../i18n/useI18n";
import { pickDefaultBotAvatar } from "../../lib/botAvatar";
import { formatJobSchedule } from "../../lib/formatJobSchedule";
import { Button } from "../ui/Button";
import { FormField } from "../ui/FormField";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";
import { TextInput } from "../ui/TextInput";
import { BotAvatarPicker } from "./BotAvatarPicker";

export interface BotCreateDialogProps {
    open: boolean;
    templates: readonly BotTemplateSummary[];
    onClose: () => void;
    onCreate: (params: BotsCreateParams) => Promise<void>;
}

const BLANK_TEMPLATE = "__blank__";

export function BotCreateDialog({ open, templates, onClose, onCreate }: BotCreateDialogProps) {
    const { t } = useT();
    const [templateId, setTemplateId] = useState(BLANK_TEMPLATE);
    const [name, setName] = useState("");
    const [handle, setHandle] = useState("");
    const [avatar, setAvatar] = useState("");
    const [description, setDescription] = useState("");
    const [fsTools, setFsTools] = useState<BotToolsPolicy["fsTools"]>(
        DEFAULT_BOT_TOOLS_POLICY.fsTools,
    );
    const [shell, setShell] = useState<BotToolsPolicy["shell"]>(DEFAULT_BOT_TOOLS_POLICY.shell);
    const [subagents, setSubagents] = useState<BotToolsPolicy["subagents"]>(
        DEFAULT_BOT_TOOLS_POLICY.subagents,
    );
    const [unattendedPolicy, setUnattendedPolicy] = useState<BotUnattendedPolicy>(
        DEFAULT_BOT_TOOLS_POLICY.unattendedPolicy,
    );
    const [includeDefaultJobs, setIncludeDefaultJobs] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const selectedTemplate =
        templateId !== BLANK_TEMPLATE
            ? templates.find((item) => item.id === templateId)
            : undefined;
    const templateJobs = selectedTemplate?.defaultJobs ?? [];

    useEffect(() => {
        if (!open) return;
        setTemplateId(BLANK_TEMPLATE);
        setName("");
        setHandle("");
        setAvatar(pickDefaultBotAvatar());
        setDescription("");
        setFsTools(DEFAULT_BOT_TOOLS_POLICY.fsTools);
        setShell(DEFAULT_BOT_TOOLS_POLICY.shell);
        setSubagents(DEFAULT_BOT_TOOLS_POLICY.subagents);
        setUnattendedPolicy(DEFAULT_BOT_TOOLS_POLICY.unattendedPolicy);
        setIncludeDefaultJobs(true);
        setError(null);
    }, [open]);

    const handleTemplateChange = (next: string) => {
        setTemplateId(next);
        if (next === BLANK_TEMPLATE) {
            setFsTools(DEFAULT_BOT_TOOLS_POLICY.fsTools);
            setShell(DEFAULT_BOT_TOOLS_POLICY.shell);
            setSubagents(DEFAULT_BOT_TOOLS_POLICY.subagents);
            setUnattendedPolicy(DEFAULT_BOT_TOOLS_POLICY.unattendedPolicy);
            return;
        }
        const tpl = templates.find((item) => item.id === next);
        if (!tpl) return;
        if (!name.trim()) setName(tpl.name);
        if (!description.trim()) setDescription(tpl.description);
        if (tpl.avatar) setAvatar(tpl.avatar);
        setFsTools(tpl.defaultToolsPolicy.fsTools);
        setShell(tpl.defaultToolsPolicy.shell);
        setSubagents(tpl.defaultToolsPolicy.subagents);
        setUnattendedPolicy(
            tpl.defaultToolsPolicy.unattendedPolicy ?? DEFAULT_BOT_TOOLS_POLICY.unattendedPolicy,
        );
    };

    const submit = async () => {
        if (!name.trim()) {
            setError(t("bots.nameRequired"));
            return;
        }
        setSaving(true);
        setError(null);
        try {
            await onCreate({
                name: name.trim(),
                ...(templateId !== BLANK_TEMPLATE ? { templateId } : {}),
                ...(templateJobs.length > 0 && !includeDefaultJobs
                    ? { skipDefaultJobs: true }
                    : {}),
                ...(handle.trim() ? { handle: handle.trim().toLowerCase() } : {}),
                ...(avatar ? { avatar } : {}),
                ...(description.trim() ? { description: description.trim() } : {}),
                toolsPolicy: { fsTools, shell, subagents, unattendedPolicy },
            });
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal
            open={open}
            onClose={onClose}
            dismissible={!saving}
            title={t("bots.createTitle")}
            description={t("bots.createDesc")}
            size="lg"
            actions={
                <>
                    <Button variant="ghost" onClick={onClose} disabled={saving}>
                        {t("bots.cancel")}
                    </Button>
                    <Button variant="primary" onClick={() => void submit()} disabled={saving}>
                        {saving ? t("bots.saving") : t("bots.createAction")}
                    </Button>
                </>
            }
        >
            <div className="bot-modal-fields">
                <FormField label={t("bots.templateLabel")}>
                    <Select
                        value={templateId}
                        onValueChange={handleTemplateChange}
                        label={t("bots.templateLabel")}
                        options={[
                            { value: BLANK_TEMPLATE, label: t("bots.templateBlank") },
                            ...templates.map((tpl) => ({
                                value: tpl.id,
                                label: tpl.name,
                                badge:
                                    tpl.source === "builtin"
                                        ? t("bots.templateBuiltin")
                                        : t("bots.templateUser"),
                            })),
                        ]}
                    />
                </FormField>
                <FormField label={t("bots.avatarLabel")}>
                    <BotAvatarPicker
                        value={avatar}
                        name={name}
                        disabled={saving}
                        onChange={setAvatar}
                    />
                </FormField>
                <FormField label={t("bots.nameLabel")}>
                    <TextInput
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder={t("bots.namePlaceholder")}
                        autoFocus
                    />
                </FormField>
                <FormField label={t("bots.handleLabel")} hint={t("bots.handleHint")}>
                    <TextInput
                        value={handle}
                        onChange={(e) => setHandle(e.target.value)}
                        placeholder={t("bots.handlePlaceholder")}
                    />
                </FormField>
                <FormField label={t("bots.descLabel")}>
                    <Textarea
                        rows={3}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder={t("bots.descPlaceholder")}
                    />
                </FormField>
                <p className="bot-modal-hint" role="note">
                    {t("bots.createToolsPolicyHint")}
                </p>
                <div className="bot-modal-row">
                    <FormField label={t("bots.fsToolsLabel")}>
                        <Select
                            value={fsTools}
                            onValueChange={(v) => setFsTools(v as BotToolsPolicy["fsTools"])}
                            label={t("bots.fsToolsLabel")}
                            options={[
                                { value: "allow", label: t("bots.fsAllow") },
                                { value: "read-only", label: t("bots.fsReadOnly") },
                                { value: "deny", label: t("bots.fsDeny") },
                            ]}
                        />
                    </FormField>
                    <FormField
                        label={t("bots.unattendedPolicyLabel")}
                        hint={t("bots.unattendedPolicyHint")}
                    >
                        <Select
                            value={unattendedPolicy}
                            onValueChange={(v) => setUnattendedPolicy(v as BotUnattendedPolicy)}
                            label={t("bots.unattendedPolicyLabel")}
                            options={[
                                { value: "read-only", label: t("bots.unattendedReadOnly") },
                                {
                                    value: "queue-approval",
                                    label: t("bots.unattendedQueueApproval"),
                                },
                                { value: "allow-scoped", label: t("bots.unattendedAllowScoped") },
                            ]}
                        />
                    </FormField>
                </div>
                <div className="bot-modal-row">
                    <FormField label={t("bots.shellLabel")}>
                        <Select
                            value={shell}
                            onValueChange={(v) => setShell(v as BotToolsPolicy["shell"])}
                            label={t("bots.shellLabel")}
                            options={[
                                { value: "allow", label: t("bots.shellAllowShort") },
                                { value: "deny", label: t("bots.shellDenyShort") },
                            ]}
                        />
                    </FormField>
                    <FormField label={t("bots.subagentsLabel")}>
                        <Select
                            value={subagents}
                            onValueChange={(v) => setSubagents(v as BotToolsPolicy["subagents"])}
                            label={t("bots.subagentsLabel")}
                            options={[
                                { value: "allow", label: t("bots.subagentsAllowShort") },
                                { value: "deny", label: t("bots.subagentsDenyShort") },
                            ]}
                        />
                    </FormField>
                </div>
                {unattendedPolicy === "queue-approval" && (
                    <p className="bot-modal-hint" role="note">
                        {t("bots.unattendedQueueApprovalHonestHint")}
                    </p>
                )}
                {templateJobs.length > 0 && (
                    <div className="bot-template-jobs-preview">
                        <div className="bot-template-jobs-preview__header">
                            <span>
                                {t("bots.templateDefaultJobsTitle", {
                                    count: templateJobs.length,
                                })}
                            </span>
                            <Switch
                                checked={includeDefaultJobs}
                                onChange={setIncludeDefaultJobs}
                                label={t("bots.templateDefaultJobsToggle")}
                            />
                        </div>
                        <ul className="bot-template-jobs-preview__list">
                            {templateJobs.map((job) => (
                                <li key={job.name} className="bot-template-jobs-preview__item">
                                    <span className="bot-template-jobs-preview__name">
                                        {job.name}
                                    </span>
                                    <code className="bot-template-jobs-preview__sched">
                                        {formatJobSchedule(job.schedule, (mins) =>
                                            t("bots.scheduleEveryMinutes", { count: mins }),
                                        )}
                                    </code>
                                    <span className="bot-template-jobs-preview__state">
                                        {job.enabled
                                            ? t("bots.templateJobEnabled")
                                            : t("bots.templateJobPaused")}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}
                {error && (
                    <p className="bot-modal-error" role="alert">
                        {error}
                    </p>
                )}
            </div>
        </Modal>
    );
}
