/**
 * ToolsDimensionPolicyBar — inline runtime tool policy strip rendered above
 * ToolsPane for IM and Bot dimensions inside ConfigModal.
 *
 * - IM dimension: edits chat-level `fsTools` & `shell` via `useImPolicy`,
 *   with a quick link to Channel defaults.
 * - Bot dimension: edits `fsTools`, `shell`, and `subagents` via `bots.update`,
 *   surfacing an accent Callout when `subagents` is disabled.
 *
 * Every mutation triggers `onPolicyChanged` so the Tools list below refreshes
 * immediately to reflect the new effective tool registry.
 */

import {
    type BotProfile,
    type BotsUpdateParams,
    type BotUnattendedPolicy,
    type ImExecutionDirMode,
    type ImFsToolsVerdict,
    type ImWorkspacePolicyPatch,
    parseBotCwd,
    parseImCwd,
} from "@taco-ai/protocol";
import { useMemo, useState } from "react";
import type { ConfigModalSection } from "../../hooks/useConfigModalState";
import { useImPolicy } from "../../hooks/useImPolicy";
import { useT } from "../../i18n/useI18n";
import type { TacoClient } from "../../lib/clients/tacoClient";
import type { WorkspaceMode } from "../../lib/conversationMode";
import { ImPolicyDialog } from "../ImPolicyDialog.tsx";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { SegmentedControl, type SegmentedOption } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";

export interface ToolsDimensionPolicyBarProps {
    client: TacoClient;
    mode: WorkspaceMode;
    targetCwd: string | undefined;
    bots?: readonly BotProfile[];
    onUpdateBot?: (params: BotsUpdateParams) => Promise<unknown>;
    onPolicyChanged?: () => void;
    onJumpSection?: (section: ConfigModalSection) => void;
}

export function ToolsDimensionPolicyBar({
    client,
    mode,
    targetCwd,
    bots,
    onUpdateBot,
    onPolicyChanged,
    onJumpSection,
}: ToolsDimensionPolicyBarProps) {
    const { t } = useT();
    const [botSaving, setBotSaving] = useState(false);
    const [botError, setBotError] = useState<string | null>(null);
    /** The full policy editor for the session this bar belongs to. */
    const [policyOpen, setPolicyOpen] = useState(false);

    const imRoute = useMemo(
        () => (mode === "im" && targetCwd ? (parseImCwd(targetCwd) ?? null) : null),
        [mode, targetCwd],
    );
    const botRoute = useMemo(
        () => (mode === "bot" && targetCwd ? (parseBotCwd(targetCwd) ?? null) : null),
        [mode, targetCwd],
    );

    const imPolicy = useImPolicy(client, imRoute, Boolean(imRoute));

    const fsOptions = useMemo<readonly SegmentedOption<ImFsToolsVerdict>[]>(
        () => [
            { value: "deny", label: t("configModal.toolsPolicyFsDeny"), activeTone: "danger" },
            { value: "read-only", label: t("configModal.toolsPolicyFsReadOnly") },
            { value: "allow", label: t("configModal.toolsPolicyFsAllow"), activeTone: "ok" },
        ],
        [t],
    );

    const execDirOptions = useMemo<
        readonly SegmentedOption<Exclude<ImExecutionDirMode, "custom">>[]
    >(
        () => [
            { value: "shared", label: t("configModal.toolsPolicyExecDirShared") },
            { value: "per-chat", label: t("configModal.toolsPolicyExecDirPerChat") },
        ],
        [t],
    );

    const unattendedOptions = useMemo(
        () => [
            { value: "read-only", label: t("bots.unattendedReadOnly") },
            { value: "queue-approval", label: t("bots.unattendedQueueApproval") },
            { value: "allow-scoped", label: t("bots.unattendedAllowScoped") },
        ],
        [t],
    );

    if (mode === "im" && imRoute) {
        const effectiveTools = imPolicy.data?.resolved.tools;
        const effectiveExecDir = imPolicy.data?.resolved.executionDir;
        const fsTools: ImFsToolsVerdict = effectiveTools?.fsTools ?? "deny";
        const shellAllowed = effectiveTools?.shell === "allow";
        const execDirMode: ImExecutionDirMode = effectiveExecDir?.mode ?? "shared";

        const updateImPolicy = async (patch: ImWorkspacePolicyPatch) => {
            const ok = await imPolicy.saveChatOverride(imRoute, patch);
            if (ok) onPolicyChanged?.();
        };

        const imBusy = imPolicy.loading || imPolicy.saving;
        const imFsOptions = fsOptions.map((opt) => ({ ...opt, disabled: imPolicy.saving }));
        const imExecDirOptions = execDirOptions.map((opt) => ({
            ...opt,
            disabled: imPolicy.saving,
        }));

        return (
            <>
                <div className="tools-policy-bar" aria-busy={imBusy}>
                    <div className="tools-policy-bar__head">
                        <span className="tools-policy-bar__title">
                            <span className="ui-mode-dot ui-mode-dot--im" aria-hidden="true" />
                            {t("configModal.toolsPolicyImTitle")}
                        </span>
                        <div className="tools-policy-bar__actions">
                            <Button size="sm" variant="ghost" onClick={() => setPolicyOpen(true)}>
                                {t("configModal.toolsPolicyEditPolicy")}
                            </Button>
                            {onJumpSection && (
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => onJumpSection("channels")}
                                >
                                    {t("configModal.toolsPolicyManageChannels")}
                                </Button>
                            )}
                        </div>
                    </div>
                    <div className="tools-policy-bar__grid">
                        <div className="tools-policy-control">
                            <span className="tools-policy-control__label">
                                {t("configModal.toolsPolicyFs")}
                            </span>
                            <SegmentedControl
                                label={t("configModal.toolsPolicyFs")}
                                size="mini"
                                value={fsTools}
                                options={imFsOptions}
                                onValueChange={(next) =>
                                    void updateImPolicy({ tools: { fsTools: next } })
                                }
                            />
                        </div>
                        <div className="tools-policy-control">
                            <span className="tools-policy-control__label">
                                {t("configModal.toolsPolicyShell")}
                            </span>
                            <Switch
                                checked={shellAllowed}
                                disabled={imPolicy.saving || imPolicy.loading}
                                label={t("configModal.toolsPolicyShell")}
                                onChange={(checked) =>
                                    void updateImPolicy({
                                        tools: { shell: checked ? "allow" : "deny" },
                                    })
                                }
                            />
                        </div>
                        <div className="tools-policy-control">
                            <span className="tools-policy-control__label">
                                {t("configModal.toolsPolicyExecDir")}
                            </span>
                            {execDirMode === "custom" ? (
                                <Badge
                                    tone="info"
                                    size="xs"
                                    title={effectiveExecDir?.path ?? undefined}
                                >
                                    {t("configModal.toolsPolicyExecDirCustom", {
                                        path: effectiveExecDir?.path ?? "",
                                    })}
                                </Badge>
                            ) : (
                                <SegmentedControl
                                    label={t("configModal.toolsPolicyExecDir")}
                                    size="mini"
                                    value={execDirMode}
                                    options={imExecDirOptions}
                                    onValueChange={(next) =>
                                        void updateImPolicy({ executionDir: { mode: next } })
                                    }
                                />
                            )}
                        </div>
                    </div>
                    {imPolicy.error && (
                        <Callout tone="warn" role="alert">
                            {imPolicy.error}
                        </Callout>
                    )}
                    <span className="tools-policy-bar__note">
                        {t("configModal.toolsPolicyLiveHint")}
                    </span>
                </div>
                <ImPolicyDialog
                    open={policyOpen}
                    scope={
                        imRoute
                            ? {
                                  channelId: imRoute.channelId,
                                  peerId: imRoute.peerId,
                                  chatId: imRoute.chatId,
                              }
                            : null
                    }
                    client={client}
                    onClose={() => {
                        setPolicyOpen(false);
                        onPolicyChanged?.();
                    }}
                />
            </>
        );
    }

    if (mode === "bot" && botRoute) {
        const bot = bots?.find((entry) => entry.id === botRoute.botId);
        if (!bot) return null;

        const { fsTools, shell, subagents } = bot.toolsPolicy;
        const unattendedPolicy: BotUnattendedPolicy =
            bot.toolsPolicy.unattendedPolicy ?? "read-only";
        const channelsOutboundAllowed = bot.toolsPolicy.channels?.mode === "allowlist";
        const allowedChannelsList = bot.toolsPolicy.channels?.allowedChannels ?? [];

        const patchBotTools = async (patch: Partial<BotProfile["toolsPolicy"]>) => {
            if (!onUpdateBot || botSaving) return;
            setBotSaving(true);
            setBotError(null);
            try {
                await onUpdateBot({
                    botId: bot.id,
                    toolsPolicy: { ...bot.toolsPolicy, ...patch },
                });
                onPolicyChanged?.();
            } catch (err) {
                setBotError(err instanceof Error ? err.message : String(err));
            } finally {
                setBotSaving(false);
            }
        };

        return (
            <div className="tools-policy-bar" aria-busy={botSaving}>
                <div className="tools-policy-bar__head">
                    <span className="tools-policy-bar__title">
                        <span className="ui-mode-dot ui-mode-dot--bot" aria-hidden="true" />
                        {t("configModal.toolsPolicyBotTitle")}
                    </span>
                </div>
                <div className="tools-policy-bar__grid">
                    <div className="tools-policy-control">
                        <span className="tools-policy-control__label">
                            {t("configModal.toolsPolicyFs")}
                        </span>
                        <SegmentedControl
                            label={t("configModal.toolsPolicyFs")}
                            size="mini"
                            value={fsTools}
                            options={fsOptions.map((opt) => ({
                                ...opt,
                                disabled: botSaving || !onUpdateBot,
                            }))}
                            onValueChange={(next) => void patchBotTools({ fsTools: next })}
                        />
                    </div>
                    <div className="tools-policy-control">
                        <span className="tools-policy-control__label">
                            {t("configModal.toolsPolicyShell")}
                        </span>
                        <Switch
                            checked={shell === "allow"}
                            disabled={botSaving || !onUpdateBot}
                            label={t("configModal.toolsPolicyShell")}
                            onChange={(checked) =>
                                void patchBotTools({ shell: checked ? "allow" : "deny" })
                            }
                        />
                    </div>
                    <div className="tools-policy-control">
                        <span className="tools-policy-control__label">
                            {t("configModal.toolsPolicySubagents")}
                        </span>
                        <Switch
                            checked={subagents === "allow"}
                            disabled={botSaving || !onUpdateBot}
                            label={t("configModal.toolsPolicySubagents")}
                            onChange={(checked) =>
                                void patchBotTools({ subagents: checked ? "allow" : "deny" })
                            }
                        />
                    </div>
                    <div className="tools-policy-control">
                        <span className="tools-policy-control__label">
                            {t("configModal.toolsPolicyUnattended")}
                        </span>
                        <Select
                            label={t("configModal.toolsPolicyUnattended")}
                            variant="menu"
                            disabled={botSaving || !onUpdateBot}
                            value={unattendedPolicy}
                            options={unattendedOptions}
                            onValueChange={(next) =>
                                void patchBotTools({
                                    unattendedPolicy: next as BotUnattendedPolicy,
                                })
                            }
                        />
                    </div>
                    <div className="tools-policy-control">
                        <span className="tools-policy-control__label">
                            {t("configModal.toolsPolicyChannels")}
                        </span>
                        <Switch
                            checked={channelsOutboundAllowed}
                            disabled={botSaving || !onUpdateBot}
                            label={t("configModal.toolsPolicyChannels")}
                            onChange={(checked) =>
                                void patchBotTools({
                                    channels: checked
                                        ? {
                                              mode: "allowlist",
                                              allowedChannels: allowedChannelsList,
                                              ...(bot.toolsPolicy.channels?.allowedRoutes?.length
                                                  ? {
                                                        allowedRoutes: [
                                                            ...bot.toolsPolicy.channels
                                                                .allowedRoutes,
                                                        ],
                                                    }
                                                  : {}),
                                          }
                                        : { mode: "deny" },
                                })
                            }
                        />
                        {channelsOutboundAllowed && allowedChannelsList.length > 0 && (
                            <span
                                className="tools-policy-control__value"
                                title={allowedChannelsList.join(", ")}
                            >
                                {allowedChannelsList.join(", ")}
                            </span>
                        )}
                    </div>
                </div>
                {subagents === "deny" && (
                    <Callout tone="warn">{t("configModal.toolsPolicySubagentsOffHint")}</Callout>
                )}
                {botError && (
                    <Callout tone="warn" role="alert">
                        {botError}
                    </Callout>
                )}
                <span className="tools-policy-bar__note">
                    {t("configModal.toolsPolicyLiveHint")}
                </span>
            </div>
        );
    }

    return null;
}
