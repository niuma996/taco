import {
    type BotChannelOutboundMode,
    type BotsDeleteParams,
    type BotsGetResult,
    type BotsUpdateParams,
    type BotUnattendedPolicy,
    type ImFsToolsVerdict,
    type ImRoute,
    makeBotCwd,
    THINKING_LEVELS,
    type ThinkingLevel,
} from "@taco-ai/protocol";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n/useI18n";
import { ConfirmModal } from "../ConfirmModal";
import { Button } from "../ui/Button";
import { FormField } from "../ui/FormField";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";
import { TextInput } from "../ui/TextInput";
import { BotAvatarPicker } from "./BotAvatarPicker";

const INHERIT_VALUE = "__inherit__";

/** Three capability presets — the supported way to configure a bot's tool ceiling. */
type CapabilityPreset = "observer" | "collaborator" | "autonomous";

const CAPABILITY_PRESETS: Record<
    CapabilityPreset,
    {
        readonly fsTools: ImFsToolsVerdict;
        readonly shell: boolean;
        readonly subagents: boolean;
        readonly unattendedPolicy: BotUnattendedPolicy;
    }
> = {
    observer: {
        fsTools: "read-only",
        shell: false,
        subagents: false,
        unattendedPolicy: "read-only",
    },
    collaborator: {
        fsTools: "allow",
        shell: true,
        subagents: true,
        unattendedPolicy: "queue-approval",
    },
    autonomous: {
        fsTools: "allow",
        shell: true,
        subagents: true,
        unattendedPolicy: "allow-scoped",
    },
};

interface BotModelOption {
    readonly provider: string;
    readonly id: string;
    readonly name?: string;
}

export interface BotProfileModalProps {
    botId: string | null;
    modelOptions?: readonly BotModelOption[];
    onClose: () => void;
    loadDetail: (botId: string) => Promise<BotsGetResult>;
    onSave: (params: BotsUpdateParams) => Promise<unknown>;
    onDelete: (params: BotsDeleteParams) => Promise<void>;
    onSaveTemplate: (botId: string, name?: string) => Promise<unknown>;
    onManageAssociations: (cwd: string) => void;
    onOpenConfigView: (view: "agents" | "skills" | "memory") => void;
    loadAvailableChannels?: () => Promise<
        readonly { readonly channelId: string; readonly name: string }[]
    >;
}

export function BotProfileModal({
    botId,
    modelOptions = [],
    onClose,
    loadDetail,
    onSave,
    onDelete,
    onSaveTemplate,
    onManageAssociations,
    onOpenConfigView,
    loadAvailableChannels,
}: BotProfileModalProps) {
    const { t } = useT();
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [confirmDeleteMode, setConfirmDeleteMode] = useState<"archive" | "purge" | null>(null);
    const [name, setName] = useState("");
    const [handle, setHandle] = useState("");
    const [avatar, setAvatar] = useState("");
    const [isMaster, setIsMaster] = useState(false);
    const [description, setDescription] = useState("");
    const [agentsMd, setAgentsMd] = useState("");
    const [modelKey, setModelKey] = useState<string>(INHERIT_VALUE);
    const [thinkingLevel, setThinkingLevel] = useState<string>(INHERIT_VALUE);
    const [fsTools, setFsTools] = useState<ImFsToolsVerdict>("allow");
    const applyPreset = (preset: CapabilityPreset) => {
        const p = CAPABILITY_PRESETS[preset];
        setFsTools(p.fsTools);
        setShellAllowed(p.shell);
        setSubagentsAllowed(p.subagents);
        setUnattendedPolicy(p.unattendedPolicy);
    };
    const [unattendedPolicy, setUnattendedPolicy] = useState<BotUnattendedPolicy>("read-only");
    const [channelOutboundMode, setChannelOutboundMode] = useState<BotChannelOutboundMode>("deny");
    const [allowedChannelIds, setAllowedChannelIds] = useState<string[]>([]);
    const [preservedAllowedRoutes, setPreservedAllowedRoutes] = useState<readonly ImRoute[]>([]);
    const [availableChannels, setAvailableChannels] = useState<
        readonly { readonly channelId: string; readonly name: string }[]
    >([]);
    const [shellAllowed, setShellAllowed] = useState(true);
    const [subagentsAllowed, setSubagentsAllowed] = useState(true);
    const [inheritInstructions, setInheritInstructions] = useState(false);
    const [inheritMemory, setInheritMemory] = useState(false);

    useEffect(() => {
        if (!botId) return;
        let cancelled = false;
        setLoading(true);
        setError(null);
        setNotice(null);
        setConfirmDeleteMode(null);
        void loadDetail(botId)
            .then(({ bot, agentsMd: md }) => {
                if (cancelled) return;
                setName(bot.name);
                setHandle(bot.handle);
                setAvatar(bot.avatar ?? "");
                setIsMaster(Boolean(bot.isMaster));
                setDescription(bot.description);
                setAgentsMd(md);
                setModelKey(
                    bot.model ? `${bot.model.provider}::${bot.model.modelId}` : INHERIT_VALUE,
                );
                setThinkingLevel(bot.thinkingLevel ?? INHERIT_VALUE);
                setFsTools(bot.toolsPolicy.fsTools);
                setUnattendedPolicy(bot.toolsPolicy.unattendedPolicy ?? "read-only");
                setChannelOutboundMode(bot.toolsPolicy.channels?.mode ?? "deny");
                setAllowedChannelIds([...(bot.toolsPolicy.channels?.allowedChannels ?? [])]);
                setPreservedAllowedRoutes([...(bot.toolsPolicy.channels?.allowedRoutes ?? [])]);
                setShellAllowed(bot.toolsPolicy.shell === "allow");
                setSubagentsAllowed(bot.toolsPolicy.subagents === "allow");
                setInheritInstructions(bot.inheritGlobalInstructions);
                setInheritMemory(bot.inheritGlobalMemory);
            })
            .catch((err) => {
                if (!cancelled) setError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [botId, loadDetail]);

    useEffect(() => {
        if (!botId || !loadAvailableChannels) return;
        let cancelled = false;
        void loadAvailableChannels()
            .then((list) => {
                if (!cancelled) setAvailableChannels(list);
            })
            .catch(() => {
                if (!cancelled) setAvailableChannels([]);
            });
        return () => {
            cancelled = true;
        };
    }, [botId, loadAvailableChannels]);

    const modelSelectOptions = useMemo(() => {
        const list = [{ value: INHERIT_VALUE, label: t("bots.inheritDefault") }];
        const seen = new Set<string>();
        for (const opt of modelOptions) {
            const val = `${opt.provider}::${opt.id}`;
            if (seen.has(val)) continue;
            seen.add(val);
            list.push({
                value: val,
                label: opt.name ? `${opt.name} (${opt.provider})` : `${opt.id} (${opt.provider})`,
            });
        }
        if (modelKey !== INHERIT_VALUE && !seen.has(modelKey)) {
            const [provider, modelId] = modelKey.split("::");
            list.push({ value: modelKey, label: `${modelId} (${provider})` });
        }
        return list;
    }, [modelKey, modelOptions, t]);

    const save = async () => {
        if (!botId) return;
        setSaving(true);
        setError(null);
        try {
            const parsedModel =
                modelKey === INHERIT_VALUE
                    ? null
                    : (() => {
                          const sep = modelKey.indexOf("::");
                          return sep > 0
                              ? {
                                    provider: modelKey.slice(0, sep),
                                    modelId: modelKey.slice(sep + 2),
                                }
                              : null;
                      })();
            await onSave({
                botId,
                name: name.trim(),
                handle: handle.trim().toLowerCase(),
                avatar: avatar || null,
                description: description.trim(),
                agentsMd,
                model: parsedModel,
                thinkingLevel:
                    thinkingLevel === INHERIT_VALUE ? null : (thinkingLevel as ThinkingLevel),
                toolsPolicy: {
                    fsTools,
                    shell: shellAllowed ? "allow" : "deny",
                    subagents: subagentsAllowed ? "allow" : "deny",
                    unattendedPolicy,
                    channels:
                        channelOutboundMode === "allowlist"
                            ? {
                                  mode: "allowlist",
                                  allowedChannels: allowedChannelIds,
                                  ...(preservedAllowedRoutes.length > 0
                                      ? { allowedRoutes: [...preservedAllowedRoutes] }
                                      : {}),
                              }
                            : { mode: "deny" },
                },
                inheritGlobalInstructions: inheritInstructions,
                inheritGlobalMemory: inheritMemory,
            });
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleSaveTemplate = async () => {
        if (!botId) return;
        setSaving(true);
        setError(null);
        try {
            await onSaveTemplate(botId, name.trim() || undefined);
            setNotice(t("bots.templateSaved"));
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const executeDelete = async (purge: boolean) => {
        if (!botId) return;
        setSaving(true);
        setError(null);
        try {
            await onDelete({ botId, purge });
            setConfirmDeleteMode(null);
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    return (
        <>
            <Modal
                open={botId !== null}
                onClose={onClose}
                dismissible={!saving}
                title={t("bots.profileTitle")}
                size="lg"
                actions={
                    <>
                        {!isMaster && (
                            <>
                                <Button
                                    variant="ghost"
                                    onClick={() => setConfirmDeleteMode("archive")}
                                    disabled={saving || loading}
                                >
                                    {t("bots.archiveAction")}
                                </Button>
                                <Button
                                    variant="danger"
                                    onClick={() => setConfirmDeleteMode("purge")}
                                    disabled={saving || loading}
                                >
                                    {t("bots.deleteAction")}
                                </Button>
                            </>
                        )}
                        <Button
                            variant="ghost"
                            onClick={() => void handleSaveTemplate()}
                            disabled={saving || loading}
                        >
                            {t("bots.saveAsTemplate")}
                        </Button>
                        <Button variant="ghost" onClick={onClose} disabled={saving}>
                            {t("bots.cancel")}
                        </Button>
                        <Button
                            variant="primary"
                            onClick={() => void save()}
                            disabled={saving || loading}
                        >
                            {saving ? t("bots.saving") : t("bots.save")}
                        </Button>
                    </>
                }
            >
                {loading ? (
                    <p className="bot-muted-text">{t("bots.loading")}</p>
                ) : (
                    <div className="bot-modal-fields">
                        <FormField label={t("bots.avatarLabel")}>
                            <BotAvatarPicker
                                value={avatar}
                                name={name}
                                isMaster={isMaster}
                                disabled={saving}
                                onChange={setAvatar}
                            />
                        </FormField>
                        <div className="bot-modal-row">
                            <FormField label={t("bots.nameLabel")}>
                                <TextInput value={name} onChange={(e) => setName(e.target.value)} />
                            </FormField>
                            <FormField label={t("bots.handleLabel")}>
                                <TextInput
                                    value={handle}
                                    onChange={(e) => setHandle(e.target.value)}
                                />
                            </FormField>
                        </div>
                        <FormField label={t("bots.descLabel")}>
                            <TextInput
                                value={description}
                                onChange={(e) => setDescription(e.target.value)}
                            />
                        </FormField>
                        <FormField label={t("bots.agentsMdLabel")} hint={t("bots.agentsMdHint")}>
                            <Textarea
                                rows={8}
                                value={agentsMd}
                                onChange={(e) => setAgentsMd(e.target.value)}
                            />
                        </FormField>
                        <div className="bot-modal-row">
                            <FormField label={t("bots.modelOverrideLabel")}>
                                <Select
                                    value={modelKey}
                                    onValueChange={setModelKey}
                                    label={t("bots.modelOverrideLabel")}
                                    options={modelSelectOptions}
                                />
                            </FormField>
                            <FormField label={t("bots.thinkingOverrideLabel")}>
                                <Select
                                    value={thinkingLevel}
                                    onValueChange={setThinkingLevel}
                                    label={t("bots.thinkingOverrideLabel")}
                                    options={[
                                        { value: INHERIT_VALUE, label: t("bots.inheritDefault") },
                                        ...THINKING_LEVELS.map((level) => ({
                                            value: level,
                                            label: level,
                                        })),
                                    ]}
                                />
                            </FormField>
                        </div>
                        <div
                            className="bot-preset-row"
                            role="radiogroup"
                            aria-label={t("bots.presetLabel")}
                        >
                            {(["observer", "collaborator", "autonomous"] as const).map((preset) => (
                                <button
                                    key={preset}
                                    type="button"
                                    className="bot-preset-card"
                                    onClick={() => applyPreset(preset)}
                                >
                                    <span className="bot-preset-card__name">
                                        {t(
                                            `bots.preset${preset[0].toUpperCase()}${preset.slice(1)}`,
                                        )}
                                    </span>
                                    <span className="bot-preset-card__desc">
                                        {t(
                                            `bots.preset${preset[0].toUpperCase()}${preset.slice(1)}Desc`,
                                        )}
                                    </span>
                                </button>
                            ))}
                        </div>
                        <div className="bot-modal-row">
                            <FormField label={t("bots.fsToolsLabel")}>
                                <Select
                                    value={fsTools}
                                    onValueChange={(v) => setFsTools(v as ImFsToolsVerdict)}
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
                                    onValueChange={(v) =>
                                        setUnattendedPolicy(v as BotUnattendedPolicy)
                                    }
                                    label={t("bots.unattendedPolicyLabel")}
                                    options={[
                                        {
                                            value: "read-only",
                                            label: t("bots.unattendedReadOnly"),
                                        },
                                        {
                                            value: "queue-approval",
                                            label: t("bots.unattendedQueueApproval"),
                                        },
                                        {
                                            value: "allow-scoped",
                                            label: t("bots.unattendedAllowScoped"),
                                        },
                                    ]}
                                />
                            </FormField>
                        </div>
                        {unattendedPolicy === "queue-approval" && (
                            <p className="bot-modal-hint" role="note">
                                {t("bots.unattendedQueueApprovalHonestHint")}
                            </p>
                        )}
                        <div className="bot-switch-grid">
                            <div className="bot-switch-row">
                                <span>{t("bots.shellLabel")}</span>
                                <Switch
                                    checked={shellAllowed}
                                    onChange={setShellAllowed}
                                    label={t("bots.shellLabel")}
                                />
                            </div>
                            <div className="bot-switch-row">
                                <span>{t("bots.subagentsLabel")}</span>
                                <Switch
                                    checked={subagentsAllowed}
                                    onChange={setSubagentsAllowed}
                                    label={t("bots.subagentsLabel")}
                                />
                            </div>
                            <div className="bot-switch-row">
                                <span>{t("bots.inheritInstructionsLabel")}</span>
                                <Switch
                                    checked={inheritInstructions}
                                    onChange={setInheritInstructions}
                                    label={t("bots.inheritInstructionsLabel")}
                                />
                            </div>
                            <div className="bot-switch-row">
                                <span>{t("bots.inheritMemoryLabel")}</span>
                                <Switch
                                    checked={inheritMemory}
                                    onChange={setInheritMemory}
                                    label={t("bots.inheritMemoryLabel")}
                                />
                            </div>
                        </div>
                        <FormField
                            label={t("bots.channelsPolicyLabel")}
                            hint={t("bots.channelsPolicyHint")}
                        >
                            <Select
                                value={channelOutboundMode}
                                onValueChange={(v) =>
                                    setChannelOutboundMode(v as BotChannelOutboundMode)
                                }
                                label={t("bots.channelsPolicyLabel")}
                                options={[
                                    { value: "deny", label: t("bots.channelsPolicyDeny") },
                                    {
                                        value: "allowlist",
                                        label: t("bots.channelsPolicyAllowlist"),
                                    },
                                ]}
                            />
                        </FormField>
                        {channelOutboundMode === "allowlist" && (
                            <div className="bot-member-checklist">
                                {availableChannels.length === 0 ? (
                                    <p className="bot-muted-text">
                                        {t("bots.channelsPolicyEmpty")}
                                    </p>
                                ) : (
                                    availableChannels.map((ch) => {
                                        const checked = allowedChannelIds.includes(ch.channelId);
                                        return (
                                            <label key={ch.channelId} className="bot-member-check">
                                                <input
                                                    type="checkbox"
                                                    checked={checked}
                                                    onChange={(e) =>
                                                        setAllowedChannelIds((prev) =>
                                                            e.target.checked
                                                                ? [
                                                                      ...new Set([
                                                                          ...prev,
                                                                          ch.channelId,
                                                                      ]),
                                                                  ]
                                                                : prev.filter(
                                                                      (id) => id !== ch.channelId,
                                                                  ),
                                                        )
                                                    }
                                                />
                                                <span>{ch.name}</span>
                                                <span className="bot-member-check__handle">
                                                    {ch.channelId}
                                                </span>
                                            </label>
                                        );
                                    })
                                )}
                            </div>
                        )}
                        {botId && (
                            <div className="bot-quick-links">
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                        onClose();
                                        onManageAssociations(makeBotCwd(botId));
                                    }}
                                >
                                    {t("bots.manageAssociations")}
                                </Button>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                        onClose();
                                        onOpenConfigView("skills");
                                    }}
                                >
                                    {t("activity.skills")}
                                </Button>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                        onClose();
                                        onOpenConfigView("agents");
                                    }}
                                >
                                    {t("activity.agents")}
                                </Button>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                        onClose();
                                        onOpenConfigView("memory");
                                    }}
                                >
                                    {t("activity.memory")}
                                </Button>
                            </div>
                        )}
                        {notice && <p className="bot-modal-notice">{notice}</p>}
                        {error && (
                            <p className="bot-modal-error" role="alert">
                                {error}
                            </p>
                        )}
                    </div>
                )}
            </Modal>
            <ConfirmModal
                open={confirmDeleteMode !== null}
                tone={confirmDeleteMode === "purge" ? "danger" : "default"}
                title={
                    confirmDeleteMode === "purge"
                        ? t("bots.deleteConfirmTitle")
                        : t("bots.archiveConfirmTitle")
                }
                message={
                    confirmDeleteMode === "purge"
                        ? t("bots.deleteConfirmMessage", { name: name || botId || "" })
                        : t("bots.archiveConfirmMessage", { name: name || botId || "" })
                }
                confirmLabel={
                    confirmDeleteMode === "purge" ? t("bots.deleteAction") : t("bots.archiveAction")
                }
                cancelLabel={t("bots.cancel")}
                busy={saving}
                onConfirm={() => void executeDelete(confirmDeleteMode === "purge")}
                onCancel={() => setConfirmDeleteMode(null)}
            />
        </>
    );
}
