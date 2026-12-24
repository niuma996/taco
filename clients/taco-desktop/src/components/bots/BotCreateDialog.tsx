import type {
    BotsCreateParams,
    BotTemplateSummary,
    BotToolsPolicy,
    BotUnattendedPolicy,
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

function summarizeToolsPolicy(policy: BotToolsPolicy, t: (key: string) => string): string {
    const fsKey =
        policy.fsTools === "allow"
            ? "bots.fsAllow"
            : policy.fsTools === "read-only"
              ? "bots.fsReadOnly"
              : "bots.fsDeny";
    return [
        t(fsKey),
        t(policy.shell === "deny" ? "bots.shellDenyShort" : "bots.shellAllowShort"),
        t(policy.subagents === "deny" ? "bots.subagentsDenyShort" : "bots.subagentsAllowShort"),
    ].join(" · ");
}

export function BotCreateDialog({ open, templates, onClose, onCreate }: BotCreateDialogProps) {
    const { t } = useT();
    const [templateId, setTemplateId] = useState(BLANK_TEMPLATE);
    const [name, setName] = useState("");
    const [handle, setHandle] = useState("");
    const [avatar, setAvatar] = useState("");
    const [description, setDescription] = useState("");
    const [unattendedPolicy, setUnattendedPolicy] = useState<BotUnattendedPolicy>("read-only");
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
        setUnattendedPolicy("read-only");
        setIncludeDefaultJobs(true);
        setError(null);
    }, [open]);

    const handleTemplateChange = (next: string) => {
        setTemplateId(next);
        if (next === BLANK_TEMPLATE) {
            setUnattendedPolicy("read-only");
            return;
        }
        const tpl = templates.find((item) => item.id === next);
        if (!tpl) return;
        if (!name.trim()) setName(tpl.name);
        if (!description.trim()) setDescription(tpl.description);
        if (tpl.avatar) setAvatar(tpl.avatar);
        setUnattendedPolicy(tpl.defaultToolsPolicy?.unattendedPolicy ?? "read-only");
    };

    const templateToolsSummary = selectedTemplate
        ? summarizeToolsPolicy(selectedTemplate.defaultToolsPolicy, t)
        : "";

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
                toolsPolicy: { unattendedPolicy },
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
            size="md"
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
                {selectedTemplate && (
                    <p className="bot-modal-hint" role="note">
                        {templateToolsSummary}
                    </p>
                )}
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
