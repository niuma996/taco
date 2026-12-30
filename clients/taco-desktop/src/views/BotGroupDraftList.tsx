/**
 * Isolated streaming draft bubble list for `BotGroupPane`.
 *
 * Subscribes directly to `BotGroupDraftStore` for the active `groupId` so
 * high-frequency `draftDelta` updates re-render only the active draft bubbles,
 * leaving `<App>`, the sidebar, and historical message rows untouched.
 */

import type { BotProfile } from "@taco-ai/protocol";
import { memo, useCallback, useSyncExternalStore } from "react";
import { BotAvatar } from "../components/bots/BotAvatar";
import { GroupMessageBody } from "../components/bots/GroupMessageBody";
import type { BotGroupMemberLiveState } from "../hooks/useBotCluster";
import type { BotGroupDraftStore } from "../lib/botGroupDraftStore";

const NOOP_DRAFT_SUBSCRIBE = (): (() => void) => () => undefined;
const EMPTY_DRAFTS: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY_MENTION_IDS: readonly string[] = Object.freeze([]);

interface BotGroupActiveEntry {
    readonly botId: string;
    readonly bot: BotProfile | undefined;
    readonly status: BotGroupMemberLiveState;
}

export interface BotGroupDraftListProps {
    readonly groupId: string;
    readonly draftStore?: BotGroupDraftStore;
    readonly activeEntries: readonly BotGroupActiveEntry[];
    readonly members: readonly BotProfile[];
    readonly onOpenBot?: (botId: string) => void;
}

export const BotGroupDraftList = memo(function BotGroupDraftList({
    groupId,
    draftStore,
    activeEntries,
    members,
    onOpenBot,
}: BotGroupDraftListProps) {
    const subscribe = useCallback(
        (listener: () => void) =>
            draftStore ? draftStore.subscribe(groupId, listener) : NOOP_DRAFT_SUBSCRIBE(),
        [draftStore, groupId],
    );
    const getSnapshot = useCallback(
        () => (draftStore ? draftStore.getSnapshot(groupId) : EMPTY_DRAFTS),
        [draftStore, groupId],
    );
    const storeDrafts = useSyncExternalStore(subscribe, getSnapshot);

    const visible = activeEntries
        .map((entry) => ({
            entry,
            draftText: draftStore ? (storeDrafts[entry.botId] ?? "") : entry.status.draftText,
        }))
        .filter(
            (item) =>
                (item.entry.status.state === "speaking" ||
                    item.entry.status.state === "thinking") &&
                item.draftText.length > 0,
        );

    if (visible.length === 0) return null;

    return (
        <>
            {visible.map(({ entry, draftText }) => (
                <article
                    key={`draft-${entry.botId}`}
                    className="bot-group-msg bot-group-msg--bot bot-group-msg--draft"
                >
                    <div className="bot-group-msg__meta">
                        <BotAvatar
                            bot={entry.bot}
                            size="sm"
                            fallbackName={entry.bot?.name ?? entry.botId}
                            liveState={entry.status.state}
                        />
                        <span className="bot-group-msg__author">
                            {entry.bot?.name ?? entry.botId}
                        </span>
                        {entry.bot?.handle && (
                            <span className="bot-group-msg__handle">@{entry.bot.handle}</span>
                        )}
                    </div>
                    <div className="bot-group-msg__body">
                        <GroupMessageBody
                            content={draftText}
                            members={members}
                            markdown
                            streaming
                            allowedMentionBotIds={EMPTY_MENTION_IDS}
                            allowAllMention={false}
                            onOpenBot={onOpenBot}
                        />
                    </div>
                </article>
            ))}
        </>
    );
});
