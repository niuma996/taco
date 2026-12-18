/**
 * One card in the subagent list: avatar + agent type + description + status.
 *
 * A `detached` entry (no subSessionId — its toolResult never landed) renders
 * disabled: there is no child session left to open, so a clickable card would
 * lead nowhere.
 */

import {
    CircleCheck,
    CircleDashed,
    CircleSlash,
    CircleX,
    LoaderCircle,
    Square,
} from "lucide-react";
import { type ReactElement, useMemo } from "react";
import { useT } from "../../i18n/useI18n";
import { pickDefaultBotAvatar } from "../../lib/botAvatar";
import {
    formatSubagentElapsed,
    type SubagentEntry,
    type SubagentStatus,
} from "../../lib/chat/subagentList";
import { BotAvatar } from "../bots/BotAvatar";
import { IconButton } from "../ui/IconButton";

function StatusIcon({ status }: { status: SubagentStatus }): ReactElement {
    switch (status) {
        case "running":
            return (
                <LoaderCircle
                    size={13}
                    className="subagent-card-icon subagent-card-icon--running spin"
                    aria-hidden="true"
                />
            );
        // Same spinner as `running`: from the user's side both mean "still
        // working". The distinction is only in where liveness came from.
        case "background":
            return (
                <LoaderCircle
                    size={13}
                    className="subagent-card-icon subagent-card-icon--running spin"
                    aria-hidden="true"
                />
            );
        case "ok":
            return <CircleCheck size={13} className="subagent-card-icon" aria-hidden="true" />;
        case "error":
            return (
                <CircleX
                    size={13}
                    className="subagent-card-icon subagent-card-icon--error"
                    aria-hidden="true"
                />
            );
        case "detached":
            return (
                <CircleDashed
                    size={13}
                    className="subagent-card-icon subagent-card-icon--detached"
                    aria-hidden="true"
                />
            );
        // A deliberate stop renders neutral like `detached`, not red like
        // `error`: the user asked for this. A slash glyph reads as cancelled
        // without reusing the stop button's square, which looks like a checkbox.
        case "aborted":
            return (
                <CircleSlash
                    size={13}
                    className="subagent-card-icon subagent-card-icon--stopped"
                    aria-hidden="true"
                />
            );
    }
}

export function SubagentRow({
    entry,
    selected,
    now,
    onSelect,
    onStop,
}: {
    entry: SubagentEntry;
    selected: boolean;
    /** Current wall clock for running cards' elapsed timer. */
    now: number;
    onSelect: (subSessionId: string) => void;
    /** Stop this subagent without aborting the whole session (subagent.abort). */
    onStop?: (subSessionId: string) => void;
}): ReactElement {
    const { t } = useT();
    const detached = entry.subSessionId === null;
    const running = entry.status === "running" || entry.status === "background";
    const stoppable = running && !detached;
    // The first tool call id is persisted with the transcript and survives
    // reloads and conversation continuations, so the generated identity stays
    // stable across panel reopens (unlike a seed that switches once a
    // subSessionId arrives).
    const avatar = useMemo(
        () => pickDefaultBotAvatar(entry.firstToolCallId),
        [entry.firstToolCallId],
    );
    const bot = useMemo(() => ({ name: entry.agentType, avatar }), [entry.agentType, avatar]);
    // `speaking` maps to the working animation, which keeps the bot body and
    // sweeps ribbons around it; `thinking` replaces the body with dots. Only
    // running status animates; terminal states stay still.
    const liveState = running ? "speaking" : undefined;
    const statusLabel = t(`subagents.status.${entry.status}`);
    const elapsed =
        entry.startedAt === undefined
            ? undefined
            : (() => {
                  const end = running ? now : entry.settledAt;
                  if (end === undefined) return undefined;
                  return formatSubagentElapsed(end - entry.startedAt);
              })();
    const className = [
        "subagent-card",
        selected ? "selected" : "",
        detached ? "subagent-card--detached" : "",
        stoppable ? "subagent-card--stoppable" : "",
    ]
        .filter(Boolean)
        .join(" ");

    return (
        <li className="subagent-card-item">
            <button
                type="button"
                className={className}
                disabled={detached}
                aria-current={selected ? "true" : undefined}
                title={detached ? t("subagents.detached") : entry.description || entry.agentType}
                onClick={() => {
                    if (entry.subSessionId !== null) onSelect(entry.subSessionId);
                }}
            >
                <BotAvatar bot={bot} size="md" liveState={liveState} />
                <span className="subagent-card-body">
                    <span className="subagent-card-head">
                        <span className="subagent-card-type">{entry.agentType}</span>
                        <span className="subagent-card-status" title={statusLabel}>
                            {/* A stoppable card's stop button takes this slot
                                (absolutely positioned over it), so only an
                                empty slot keeps the head width stable. */}
                            {stoppable ? (
                                <span className="subagent-card-status-slot" aria-hidden="true" />
                            ) : (
                                <StatusIcon status={entry.status} />
                            )}
                            <span className="sr-only">{statusLabel}</span>
                        </span>
                    </span>
                    {(elapsed !== undefined || entry.description !== "") && (
                        <span className="subagent-card-desc">
                            {elapsed !== undefined && (
                                <span className="subagent-card-elapsed">{elapsed}</span>
                            )}
                            {elapsed !== undefined && entry.description !== "" && (
                                <span aria-hidden="true">·</span>
                            )}
                            {entry.description !== "" && (
                                <span className="subagent-card-desc-text">{entry.description}</span>
                            )}
                        </span>
                    )}
                </span>
            </button>
            {stoppable && entry.subSessionId !== null && onStop !== undefined && (
                // Takes the status icon's slot (a button cannot nest inside the
                // card's own <button>), so the affordance sits where the user
                // already looks for state. Filled danger red like the
                // composer's Stop: outline-only read as a checkbox.
                <IconButton
                    className="subagent-card-stop"
                    title={t("subagents.stop")}
                    aria-label={t("subagents.stop")}
                    onClick={() => onStop(entry.subSessionId as string)}
                >
                    <Square size={10} fill="currentColor" aria-hidden="true" />
                </IconButton>
            )}
        </li>
    );
}
