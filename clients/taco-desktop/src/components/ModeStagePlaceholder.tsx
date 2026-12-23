/**
 * ModeStagePlaceholder — main-stage loading, empty, unselected, and retryable
 * error view shown whenever the active conversation target does not match the
 * selected outer mode (workspace / im / bot). Prevents leaking the previous
 * mode's messages, composer, or drafts during transitions and failures.
 */

import { LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../i18n/useI18n";
import type { WorkspaceMode } from "../lib/conversationMode";
import { Button } from "./ui/Button";
import { EmptyState } from "./ui/EmptyState";

export interface ModeStagePlaceholderProps {
    readonly mode: WorkspaceMode;
    readonly status: "idle" | "resolving" | "error";
    readonly error?: string;
    /** True when the current mode's sidebar has items but none is currently selected. */
    readonly hasItems?: boolean;
    readonly onRetry: () => void;
    readonly onOpenFolder: () => void;
    readonly onManageChannels: () => void;
    readonly onNewBot: () => void;
}

const UNSELECTED_COPY: Record<WorkspaceMode, { titleKey: string; descKey: string }> = {
    workspace: {
        titleKey: "modeNav.unselectedWorkspaceTitle",
        descKey: "modeNav.unselectedWorkspaceDesc",
    },
    im: {
        titleKey: "modeNav.unselectedImTitle",
        descKey: "modeNav.unselectedImDesc",
    },
    bot: {
        titleKey: "modeNav.unselectedBotTitle",
        descKey: "modeNav.unselectedBotDesc",
    },
};

const EMPTY_CONFIG: Record<
    WorkspaceMode,
    { titleKey: string; descKey: string; ctaKey: string; variant: "primary" | "default" }
> = {
    workspace: {
        titleKey: "modeNav.emptyWorkspaceTitle",
        descKey: "modeNav.emptyWorkspaceDesc",
        ctaKey: "conversationNav.openFolder",
        variant: "primary",
    },
    im: {
        titleKey: "modeNav.emptyImTitle",
        descKey: "modeNav.emptyImDesc",
        ctaKey: "conversationNav.manageChannels",
        variant: "default",
    },
    bot: {
        titleKey: "modeNav.emptyBotTitle",
        descKey: "modeNav.emptyBotDesc",
        ctaKey: "bots.newBot",
        variant: "primary",
    },
};

export function ModeStagePlaceholder({
    mode,
    status,
    error,
    hasItems = false,
    onRetry,
    onOpenFolder,
    onManageChannels,
    onNewBot,
}: ModeStagePlaceholderProps) {
    const { t } = useT();

    let role: "status" | "alert" | undefined;
    let ariaLive: "polite" | undefined;
    let title: ReactNode;
    let description: ReactNode;
    let action: ReactNode;

    if (status === "resolving") {
        role = "status";
        ariaLive = "polite";
        description = (
            <span className="mode-stage-placeholder__loading">
                <LoaderCircle size={15} className="spin" aria-hidden="true" />
                <span>{t("modeNav.loading")}</span>
            </span>
        );
    } else if (status === "error") {
        role = "alert";
        title = t("modeNav.errorTitle");
        description = error || t("modeNav.errorDesc");
        action = (
            <Button variant="primary" size="sm" onClick={onRetry}>
                {t("conversationNav.retry")}
            </Button>
        );
    } else if (hasItems) {
        const copy = UNSELECTED_COPY[mode];
        title = t(copy.titleKey);
        description = t(copy.descKey);
        action = (
            <Button variant="primary" size="sm" onClick={onRetry}>
                {t("modeNav.openRecent")}
            </Button>
        );
    } else {
        const config = EMPTY_CONFIG[mode];
        const onAction =
            mode === "im" ? onManageChannels : mode === "bot" ? onNewBot : onOpenFolder;
        title = t(config.titleKey);
        description = t(config.descKey);
        action = (
            <Button variant={config.variant} size="sm" onClick={onAction}>
                {t(config.ctaKey)}
            </Button>
        );
    }

    return (
        <div className="main-col mode-stage-placeholder" role={role} aria-live={ariaLive}>
            <EmptyState
                className="mode-stage-placeholder__box"
                title={title}
                description={description}
                action={action}
            />
        </div>
    );
}
