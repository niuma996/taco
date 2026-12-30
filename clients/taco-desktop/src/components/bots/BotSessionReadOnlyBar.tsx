/**
 * Read-only footer notice rendered in place of the composer when inspecting
 * a bot's non-DM execution trace (`bg-*`, `sched*`, or locked `peer-*`).
 */

import { Eye, Lock } from "lucide-react";
import type { BotSessionInspectionNotice } from "../../hooks/useBotDmNavigation";
import { useT } from "../../i18n/useI18n";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";

export interface BotSessionReadOnlyBarProps {
    readonly botHandle: string;
    readonly notice: BotSessionInspectionNotice;
    readonly peerUnlocked: boolean;
    readonly onUnlockPeer: () => void;
}

export function BotSessionReadOnlyBar({
    botHandle,
    notice,
    peerUnlocked,
    onUnlockPeer,
}: BotSessionReadOnlyBarProps) {
    const { t } = useT();

    if (notice.kind === "group") {
        return (
            <Callout tone="neutral" role="status" className="bot-session-readonly-bar">
                <div className="bot-session-readonly-bar__body">
                    <Eye size={14} className="bot-session-readonly-bar__icon" aria-hidden="true" />
                    <span className="bot-session-readonly-bar__text">
                        {notice.group
                            ? t("bots.readOnlyGroupNotice", {
                                  handle: botHandle,
                                  group: notice.group.name,
                              })
                            : t("bots.readOnlyGroupUnknownNotice", {
                                  handle: botHandle,
                              })}
                    </span>
                </div>
            </Callout>
        );
    }

    if (notice.kind === "scheduled") {
        return (
            <Callout tone="neutral" role="status" className="bot-session-readonly-bar">
                <div className="bot-session-readonly-bar__body">
                    <Lock size={14} className="bot-session-readonly-bar__icon" aria-hidden="true" />
                    <span className="bot-session-readonly-bar__text">
                        {t("bots.readOnlyScheduledNotice")}
                    </span>
                </div>
            </Callout>
        );
    }

    if (peerUnlocked) return null;

    return (
        <Callout
            tone="neutral"
            role="status"
            className="bot-session-readonly-bar"
            action={
                <Button size="sm" onClick={onUnlockPeer}>
                    {t("bots.unlockPeerComposer")}
                </Button>
            }
        >
            <div className="bot-session-readonly-bar__body">
                <Lock size={14} className="bot-session-readonly-bar__icon" aria-hidden="true" />
                <span className="bot-session-readonly-bar__text">
                    {notice.sourceLabel
                        ? t("bots.readOnlyPeerNotice", { source: notice.sourceLabel })
                        : t("bots.readOnlyPeerGenericNotice")}
                </span>
            </div>
        </Callout>
    );
}
