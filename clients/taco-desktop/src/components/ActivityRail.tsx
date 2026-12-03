/**
 * ActivityRail — narrow left icon column spanning the full window height.
 *
 * Entries: chat (default) then agents/skills/memory/tools in the top group,
 * a single "more" button collapsing plugins/channels/checkpoints/schedules/
 * work/mcp, and settings pinned to the bottom group.
 * Top padding is driven by --rail-top-padding (36px on macOS to align with
 * the traffic-light center).
 *
 * The rail is too narrow to hold labels, so each button surfaces its label in
 * a tooltip on hover/focus instead of rendering it inline.
 */

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
    Bot,
    Brain,
    CalendarClock,
    Check,
    ClipboardList,
    Ellipsis,
    MessageSquare,
    MessagesCircle,
    Puzzle,
    RotateCcwClock,
    ServerCog,
    Settings,
    Sparkles,
    Wrench,
} from "lucide-react";
import { useState } from "react";

import { useT } from "../i18n/useI18n";

type ActivityView =
    | "chat"
    | "tools"
    | "skills"
    | "agents"
    | "plugins"
    | "channels"
    | "work"
    | "memory"
    | "checkpoints"
    | "schedules"
    | "mcp"
    | "settings";

type ItemDef = {
    type: ActivityView;
    icon: typeof MessageSquare;
    labelKey: string;
};

/** Views behind the "more" button — they have no rail slot of their own. */
const OVERFLOW_VIEWS: ReadonlyArray<ActivityView> = [
    "plugins",
    "channels",
    "checkpoints",
    "schedules",
    "work",
    "mcp",
];

const CHAT_ITEM: ItemDef = { type: "chat", icon: MessageSquare, labelKey: "activity.chat" };

// Ordered by daily-use frequency, not by subsystem. Memory earns a slot of
// its own — it is a content view, not a configuration surface. Plugins and
// channels are configuration surfaces, so they live behind "more".
const TOP_ITEMS: ReadonlyArray<ItemDef> = [
    { type: "agents", icon: Bot, labelKey: "activity.agents" },
    { type: "skills", icon: Sparkles, labelKey: "activity.skills" },
    { type: "memory", icon: Brain, labelKey: "activity.memory" },
    { type: "tools", icon: Wrench, labelKey: "activity.tools" },
];

const OVERFLOW_ITEMS: ReadonlyArray<ItemDef> = [
    { type: "plugins", icon: Puzzle, labelKey: "activity.plugins" },
    { type: "channels", icon: MessagesCircle, labelKey: "activity.channels" },
    { type: "checkpoints", icon: RotateCcwClock, labelKey: "activity.checkpoints" },
    { type: "schedules", icon: CalendarClock, labelKey: "activity.schedules" },
    { type: "work", icon: ClipboardList, labelKey: "activity.work" },
    { type: "mcp", icon: ServerCog, labelKey: "activity.mcp" },
];

const SETTINGS_ITEM: ItemDef = { type: "settings", icon: Settings, labelKey: "activity.settings" };

export interface ActivityRailProps {
    activeView: ActivityView;
    onSelect: (view: ActivityView) => void;
    /** When true, the Settings item shows a small status dot. Wired to
     *  the updater's "available" state by App.tsx so the user can see
     *  at a glance that an update is pending without an auto-popup. */
    hasUpdateBadge?: boolean;
}

/**
 * Hides a rail button's tooltip from the click that activates it. The label has
 * served its purpose once the view it names is on screen, so it stays dismissed
 * until the pointer leaves the button or focus moves off it — a keyboard
 * activation fires the same click but never a `pointerleave`, so without the
 * blur arm the label would stay gone for the rest of the session.
 */
function useTooltipDismiss() {
    const [dismissed, setDismissed] = useState(false);
    return {
        tooltipClassName: `activity-rail-tooltip${dismissed ? " is-dismissed" : ""}`,
        onDismiss: () => setDismissed(true),
        onRestore: () => setDismissed(false),
    };
}

function RailButton({
    type,
    icon: Icon,
    labelKey,
    activeView,
    onSelect,
    t,
    badge,
}: ItemDef & {
    activeView: ActivityView;
    onSelect: (view: ActivityView) => void;
    t: (k: string) => string;
    /** When set, render a small status dot in the button's top-right
     *  corner. The Settings item uses this for the "update available"
     *  badge — App.tsx passes `hasUpdateBadge` through conditionally. */
    badge?: boolean;
}) {
    const label = t(labelKey);
    const { tooltipClassName, onDismiss, onRestore } = useTooltipDismiss();
    return (
        <button
            type="button"
            className={`activity-rail-item${activeView === type ? " active" : ""}`}
            onClick={() => {
                onDismiss();
                onSelect(type);
            }}
            onPointerLeave={onRestore}
            onBlur={onRestore}
            aria-pressed={activeView === type}
        >
            {/* Background layer: square that takes the hover/active highlight, no clipping. */}
            <span className="activity-rail-bg" aria-hidden="true" />
            {/* Content layer: icon centered over the background. */}
            <span className="activity-rail-content">
                <Icon size={20} aria-hidden="true" />
            </span>
            {/* Label lives in a tooltip so the narrow rail never has to fit text. */}
            <span className={tooltipClassName} role="tooltip">
                {label}
            </span>
            {badge ? (
                <span
                    className="activity-rail-badge"
                    aria-label={t("activity.badgeUpdateAvailable")}
                />
            ) : null}
        </button>
    );
}

export function ActivityRail({ activeView, onSelect, hasUpdateBadge }: ActivityRailProps) {
    const { t } = useT();
    // An overflow view keeps the "more" button lit so the current location stays visible.
    const overflowActive = OVERFLOW_VIEWS.includes(activeView);
    const moreTooltip = useTooltipDismiss();
    return (
        <nav className="activity-rail" aria-label="Activity rail">
            <div className="activity-rail-top">
                <RailButton {...CHAT_ITEM} activeView={activeView} onSelect={onSelect} t={t} />
                {TOP_ITEMS.map((item) => (
                    <RailButton
                        key={item.type}
                        {...item}
                        activeView={activeView}
                        onSelect={onSelect}
                        t={t}
                    />
                ))}
                <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                        <button
                            type="button"
                            className={`activity-rail-item${overflowActive ? " active" : ""}`}
                            onClick={moreTooltip.onDismiss}
                            onPointerLeave={moreTooltip.onRestore}
                            onBlur={moreTooltip.onRestore}
                            aria-pressed={overflowActive}
                        >
                            <span className="activity-rail-bg" aria-hidden="true" />
                            <span className="activity-rail-content">
                                <Ellipsis size={20} aria-hidden="true" />
                            </span>
                            <span className={moreTooltip.tooltipClassName} role="tooltip">
                                {t("activity.more")}
                            </span>
                        </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                        <DropdownMenu.Content
                            className="ui-menu"
                            side="right"
                            sideOffset={6}
                            align="start"
                        >
                            {OVERFLOW_ITEMS.map(({ type, icon: Icon, labelKey }) => (
                                <DropdownMenu.Item
                                    key={type}
                                    className="ui-menu-item"
                                    onSelect={() => onSelect(type)}
                                >
                                    <Icon size={16} aria-hidden="true" />
                                    <span className="ui-menu-label">{t(labelKey)}</span>
                                    {activeView === type ? (
                                        <Check size={14} aria-hidden="true" />
                                    ) : null}
                                </DropdownMenu.Item>
                            ))}
                        </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                </DropdownMenu.Root>
            </div>
            <div className="activity-rail-bottom">
                <RailButton
                    {...SETTINGS_ITEM}
                    activeView={activeView}
                    onSelect={onSelect}
                    t={t}
                    badge={hasUpdateBadge}
                />
            </div>
        </nav>
    );
}
