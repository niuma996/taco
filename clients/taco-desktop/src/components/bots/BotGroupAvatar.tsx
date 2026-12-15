/**
 * BotGroupAvatar — renders a bot group's logo as a collage of member avatars:
 * - 0 members: fallback Users icon
 * - 1 member: centered single avatar
 * - 2 members: side-by-side (left, right)
 * - 3 members: pyramid (top centered, bottom-left, bottom-right)
 * - 4+ members: 2×2 grid of the first 3 members + overflow count badge (+N) in bottom-right
 */

import type { BotProfile } from "@taco-ai/protocol";
import { Users } from "lucide-react";
import { BotAvatar } from "./BotAvatar";

export interface BotGroupAvatarProps {
    readonly members: readonly Pick<BotProfile, "id" | "name" | "avatar" | "isMaster">[];
    readonly size?: "sm" | "md" | "lg";
}

const FALLBACK_ICON_SIZES = { sm: 14, md: 16, lg: 22 } as const;

export function BotGroupAvatar({ members, size = "md" }: BotGroupAvatarProps) {
    const count = members.length;

    if (count === 0) {
        return (
            <span
                className={`bot-group-avatar bot-group-avatar--${size} bot-group-avatar--empty`}
                aria-hidden="true"
            >
                <Users size={FALLBACK_ICON_SIZES[size]} aria-hidden="true" />
            </span>
        );
    }

    const layout = count === 1 ? "one" : count === 2 ? "two" : count === 3 ? "three" : "four";
    const visible = count >= 4 ? members.slice(0, 3) : members;
    const overflow = count >= 4 ? count - 3 : 0;

    return (
        <span
            className={`bot-group-avatar bot-group-avatar--${size} bot-group-avatar--${layout}`}
            data-group-layout={layout}
            aria-hidden="true"
        >
            {visible.map((member) => (
                <span key={member.id} className="bot-group-avatar__cell">
                    <BotAvatar bot={member} size="sm" />
                </span>
            ))}
            {overflow > 0 && (
                <span className="bot-group-avatar__cell bot-group-avatar__overflow">
                    +{overflow}
                </span>
            )}
        </span>
    );
}
