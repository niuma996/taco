/**
 * ChannelBotRoutingRow — lets the user bind an external IM channel's inbound
 * messages to a first-class Bot or Bot Group instead of the default IM chat.
 */

import type { BotChannelBinding, BotGroupProfile, BotProfile } from "@taco-ai/protocol";
import { useEffect, useId, useState } from "react";
import { useT } from "../../i18n/useI18n";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import { Button } from "../ui/Button";
import { Select } from "../ui/Select";
import { SettingsRow } from "../ui/SettingsSection";
import { Switch } from "../ui/Switch";
import { TextInput } from "../ui/TextInput";

const DEFAULT_IM_VALUE = "__default__";
const PAUSED_BINDING_VALUE = "__paused__";

export interface ChannelBotRoutingRowProps {
    readonly channelId: string;
    readonly disabled?: boolean;
    readonly client: TacoClient;
    readonly bots: readonly BotProfile[];
    readonly groups: readonly BotGroupProfile[];
    readonly binding: BotChannelBinding | undefined;
    readonly onChanged: () => void;
}

function toSelectValue(binding: BotChannelBinding | undefined): string {
    if (!binding) return DEFAULT_IM_VALUE;
    if (!binding.enabled) return PAUSED_BINDING_VALUE;
    return binding.target.kind === "bot"
        ? `bot:${binding.target.botId}`
        : `group:${binding.target.groupId}`;
}

function pausedTargetLabel(
    binding: BotChannelBinding,
    bots: readonly BotProfile[],
    groups: readonly BotGroupProfile[],
): string {
    if (binding.target.kind === "bot") {
        const botId = binding.target.botId;
        const bot = bots.find((b) => b.id === botId);
        return bot ? `${bot.name} (@${bot.handle})` : botId;
    }
    const groupId = binding.target.groupId;
    const group = groups.find((g) => g.id === groupId);
    return group ? group.name : groupId;
}

function parsePeerIds(raw: string): string[] {
    return [
        ...new Set(
            raw
                .split(/[\s,，;；]+/)
                .map((item) => item.trim())
                .filter(Boolean),
        ),
    ];
}

export function ChannelBotRoutingRow({
    channelId,
    disabled,
    client,
    bots,
    groups,
    binding,
    onChanged,
}: ChannelBotRoutingRowProps) {
    const { t } = useT();
    const allowGroupsLabelId = useId();
    const allowGroupsSwitchId = useId();
    const routingSelectId = useId();
    const peerInputId = useId();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const savedPeersText = (binding?.allowedPeerIds ?? []).join(", ");
    const [peersDraft, setPeersDraft] = useState(savedPeersText);

    useEffect(() => {
        setPeersDraft(savedPeersText);
    }, [savedPeersText]);

    const options = [
        { value: DEFAULT_IM_VALUE, label: t("channels.botRoutingDefault") },
        ...(binding && !binding.enabled
            ? [
                  {
                      value: PAUSED_BINDING_VALUE,
                      label: pausedTargetLabel(binding, bots, groups),
                      badge: t("channels.botRoutingPausedBadge"),
                  },
              ]
            : []),
        ...bots.map((bot) => ({
            value: `bot:${bot.id}`,
            label: `${bot.name} (@${bot.handle})`,
            badge: t("channels.botRoutingBotBadge"),
        })),
        ...groups.map((group) => ({
            value: `group:${group.id}`,
            label: group.name,
            badge: t("channels.botRoutingGroupBadge"),
        })),
    ];

    const handleChange = async (next: string) => {
        if (next === PAUSED_BINDING_VALUE) return;
        setSaving(true);
        setError(null);
        try {
            if (next === DEFAULT_IM_VALUE) {
                if (binding) {
                    await client.botChannelsDeleteBinding({ bindingId: binding.id });
                }
            } else if (next.startsWith("bot:")) {
                await client.botChannelsSetBinding({
                    channelId,
                    target: { kind: "bot", botId: next.slice(4) },
                    enabled: true,
                });
            } else if (next.startsWith("group:")) {
                await client.botChannelsSetBinding({
                    channelId,
                    target: { kind: "group", groupId: next.slice(6) },
                    enabled: true,
                });
            }
            onChanged();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setError(t("channels.botRoutingSaveError", { message }));
        } finally {
            setSaving(false);
        }
    };

    const handleToggleGroupChats = async (allowGroupChats: boolean) => {
        if (!binding) return;
        setSaving(true);
        setError(null);
        try {
            await client.botChannelsSetBinding({
                channelId,
                ...(binding.chatId ? { chatId: binding.chatId } : {}),
                target: binding.target,
                enabled: binding.enabled,
                allowGroupChats,
            });
            onChanged();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setError(t("channels.botRoutingSaveError", { message }));
        } finally {
            setSaving(false);
        }
    };

    const peersDirty = peersDraft.trim() !== savedPeersText.trim();
    const handleSavePeers = async () => {
        if (!binding || !peersDirty) return;
        setSaving(true);
        setError(null);
        try {
            await client.botChannelsSetBinding({
                channelId,
                ...(binding.chatId ? { chatId: binding.chatId } : {}),
                target: binding.target,
                enabled: binding.enabled,
                allowedPeerIds: parsePeerIds(peersDraft),
            });
            onChanged();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setError(t("channels.botRoutingSaveError", { message }));
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="channel-bot-routing-block">
            <SettingsRow
                className="channel-card-row"
                title={t("channels.botRoutingLabel")}
                labelFor={routingSelectId}
                description={
                    <>
                        <span>{t("channels.botRoutingHint")}</span>
                        {error && (
                            <span className="channel-bot-routing-error" role="alert">
                                {error}
                            </span>
                        )}
                    </>
                }
                control={
                    <Select
                        id={routingSelectId}
                        value={toSelectValue(binding)}
                        onValueChange={(v) => void handleChange(v)}
                        label={t("channels.botRoutingLabel")}
                        disabled={disabled || saving}
                        options={options}
                    />
                }
            />

            {binding && (
                <div className="channel-bot-routing-guards">
                    <div className="channel-bot-routing-guard-row">
                        <div>
                            <label
                                id={allowGroupsLabelId}
                                htmlFor={allowGroupsSwitchId}
                                className="channel-bot-routing-guard-label"
                            >
                                {t("channels.botRoutingAllowGroupsLabel")}
                            </label>
                            <p>{t("channels.botRoutingAllowGroupsHint")}</p>
                        </div>
                        <Switch
                            id={allowGroupsSwitchId}
                            checked={binding.allowGroupChats === true}
                            labelledBy={allowGroupsLabelId}
                            disabled={disabled || saving}
                            onChange={(next) => void handleToggleGroupChats(next)}
                        />
                    </div>
                    <div className="channel-bot-routing-guard-peers">
                        <label htmlFor={peerInputId} className="channel-bot-routing-guard-label">
                            {t("channels.botRoutingAllowedPeersLabel")}
                        </label>
                        <p>{t("channels.botRoutingAllowedPeersHint")}</p>
                        <div className="channel-bot-routing-guard-peers-row">
                            <TextInput
                                id={peerInputId}
                                value={peersDraft}
                                disabled={disabled || saving}
                                placeholder={t("channels.botRoutingAllowedPeersPlaceholder")}
                                onChange={(e) => setPeersDraft(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter" && peersDirty) {
                                        e.preventDefault();
                                        void handleSavePeers();
                                    }
                                }}
                            />
                            <Button
                                size="sm"
                                variant="default"
                                disabled={disabled || saving || !peersDirty}
                                onClick={() => void handleSavePeers()}
                            >
                                {t("bots.save")}
                            </Button>
                        </div>
                    </div>
                    <p>{t("channels.botRoutingPolicyHint")}</p>
                </div>
            )}
        </div>
    );
}
