/**
 * ConfigModal — unified Configuration Center modal shell (DESIGN.md).
 *
 * Dual-pane layout:
 *  - Left nav (242px, `--bg-modal-nav`): 3 honest groups (Scoped Capabilities,
 *    Extensions & Entities, Global Preferences) + bottom pinned "Outer chat
 *    stays on …" status card.
 *  - Right body (`--bg-surface`): Header bar + conditional ModalScopeBar
 *    (Group 1) or ScopeNatureBanner (Group 2/3) + section content area.
 *
 * Pure shell: delegates concrete pane rendering via `renderSection` so the
 * modal layout and decoupled state machine stay cleanly testable and loosely
 * coupled from individual feature controllers.
 */

import {
    Bot,
    Brain,
    CalendarClock,
    Cpu,
    FileText,
    MessagesCircle,
    Palette,
    Puzzle,
    ServerCog,
    ShieldCheck,
    Sparkles,
    Terminal,
    Wrench,
    X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
    type ConfigModalSection,
    type ConfigModalState,
    configSectionGroup,
} from "../../hooks/useConfigModalState";
import { useT } from "../../i18n/useI18n";
import type { WorkspaceMode } from "../../lib/conversationMode";
import { ConfirmModal } from "../ConfirmModal";
import { Modal } from "../ui/Modal";
import { ModalScopeBar } from "./ModalScopeBar";
import { ScopeNatureBanner } from "./ScopeNatureBanner";

interface NavItemDef {
    section: ConfigModalSection;
    icon: typeof Bot;
    labelKey: string;
}

const GROUP_1_ITEMS: readonly NavItemDef[] = [
    { section: "agents", icon: Bot, labelKey: "activity.agents" },
    { section: "skills", icon: Sparkles, labelKey: "activity.skills" },
    { section: "memory", icon: Brain, labelKey: "activity.memory" },
    { section: "tools", icon: Wrench, labelKey: "activity.tools" },
];

const GROUP_2_ITEMS: readonly NavItemDef[] = [
    { section: "mcp", icon: ServerCog, labelKey: "activity.mcp" },
    { section: "plugins", icon: Puzzle, labelKey: "activity.plugins" },
    { section: "channels", icon: MessagesCircle, labelKey: "activity.channels" },
    { section: "schedules", icon: CalendarClock, labelKey: "activity.schedules" },
];

const GROUP_3_ITEMS: readonly NavItemDef[] = [
    { section: "models", icon: Cpu, labelKey: "configModal.navModels" },
    { section: "context", icon: FileText, labelKey: "configModal.navContext" },
    { section: "permissions", icon: ShieldCheck, labelKey: "configModal.navPermissions" },
    { section: "appearance", icon: Palette, labelKey: "configModal.navAppearance" },
    { section: "debug", icon: Terminal, labelKey: "configModal.navDebug" },
];

const ALL_ITEMS: readonly NavItemDef[] = [...GROUP_1_ITEMS, ...GROUP_2_ITEMS, ...GROUP_3_ITEMS];

const MODE_LABEL_KEY: Record<WorkspaceMode, string> = {
    workspace: "workspaceMode.workspace",
    im: "workspaceMode.im",
    bot: "workspaceMode.bot",
};

export interface ConfigModalProps {
    state: ConfigModalState;
    outerMode: WorkspaceMode;
    outerTargetLabel: string;
    hasUpdateBadge?: boolean;
    /** When true, navigating away or closing prompts before discarding unsaved edits. */
    hasUnsavedChanges?: boolean;
    onDiscardUnsaved?: () => void;
    targetsLoading?: boolean;
    targetsError?: string | null;
    onRetryTargets?: () => void;
    onManageAssociations?: (cwd: string) => void;
    renderSection: (section: ConfigModalSection) => ReactNode;
}

export function ConfigModal({
    state,
    outerMode,
    outerTargetLabel,
    hasUpdateBadge = false,
    hasUnsavedChanges = false,
    onDiscardUnsaved,
    targetsLoading = false,
    targetsError = null,
    onRetryTargets,
    onManageAssociations,
    renderSection,
}: ConfigModalProps) {
    const { t } = useT();
    const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
    const activeGroup = configSectionGroup(state.section);
    const activeDef = ALL_ITEMS.find((item) => item.section === state.section);

    const guardAction = (action: () => void) => {
        if (hasUnsavedChanges) {
            setPendingAction(() => action);
            return;
        }
        action();
    };

    const lastCloseReqRef = useRef(state.closeRequestSeq ?? 0);
    useEffect(() => {
        const seq = state.closeRequestSeq ?? 0;
        if (seq > lastCloseReqRef.current) {
            lastCloseReqRef.current = seq;
            if (hasUnsavedChanges) {
                setPendingAction(() => state.closeModal);
            } else {
                state.closeModal();
            }
        }
    }, [state.closeRequestSeq, state.closeModal, hasUnsavedChanges]);

    const renderNavGroup = (titleKey: string, hintKey: string, items: readonly NavItemDef[]) => (
        <div className="config-modal-nav__group">
            <div className="config-modal-nav__group-head">
                <span className="config-modal-nav__group-title">{t(titleKey)}</span>
                <span className="config-modal-nav__group-hint">{t(hintKey)}</span>
            </div>
            <div className="config-modal-nav__items">
                {items.map(({ section, icon: Icon, labelKey }) => {
                    const active = state.section === section;
                    const showUpdateDot = section === "debug" && hasUpdateBadge;
                    return (
                        <button
                            key={section}
                            type="button"
                            className={`config-modal-nav__item${active ? " is-active" : ""}`}
                            aria-current={active ? "page" : undefined}
                            onClick={() => {
                                if (section !== state.section) {
                                    guardAction(() => state.setSection(section));
                                }
                            }}
                        >
                            <Icon size={14} aria-hidden="true" />
                            <span className="config-modal-nav__item-label">{t(labelKey)}</span>
                            {showUpdateDot && (
                                <span
                                    role="img"
                                    className="config-modal-nav__update-dot"
                                    aria-label={t("activity.badgeUpdateAvailable")}
                                />
                            )}
                        </button>
                    );
                })}
            </div>
        </div>
    );

    return (
        <Modal
            open={state.open}
            onClose={() => guardAction(state.closeModal)}
            title={t("configModal.title")}
            size="config"
            bare
            className="config-modal"
        >
            <div className="config-modal__shell">
                <aside className="config-modal-nav" aria-label={t("configModal.title")}>
                    <div className="config-modal-nav__brand">
                        <span className="config-modal-nav__title">{t("configModal.title")}</span>
                    </div>

                    <div className="config-modal-nav__scroll">
                        {renderNavGroup(
                            "configModal.groupScoped",
                            "configModal.groupScopedHint",
                            GROUP_1_ITEMS,
                        )}
                        {renderNavGroup(
                            "configModal.groupEntities",
                            "configModal.groupEntitiesHint",
                            GROUP_2_ITEMS,
                        )}
                        {renderNavGroup(
                            "configModal.groupGlobal",
                            "configModal.groupGlobalHint",
                            GROUP_3_ITEMS,
                        )}
                    </div>

                    <div className="config-modal-nav__outer-card">
                        <span className="config-modal-nav__outer-label">
                            {t("configModal.outerStatusLabel")}
                        </span>
                        <div className="config-modal-nav__outer-target" title={outerTargetLabel}>
                            <span
                                className={`ui-mode-dot ui-mode-dot--${outerMode}`}
                                aria-hidden="true"
                            />
                            <span className="config-modal-nav__outer-mode">
                                {t(MODE_LABEL_KEY[outerMode])}
                            </span>
                            <span className="config-modal-nav__outer-sep" aria-hidden="true">
                                ·
                            </span>
                            <span className="config-modal-nav__outer-name">{outerTargetLabel}</span>
                        </div>
                    </div>
                </aside>

                <div className="config-modal-main">
                    <div className="config-modal-main__header">
                        <h2 className="config-modal-main__title">
                            {activeDef ? t(activeDef.labelKey) : t("configModal.title")}
                        </h2>
                        <button
                            type="button"
                            className="ui-modal-close"
                            aria-label={t("configModal.close")}
                            onClick={() => guardAction(state.closeModal)}
                        >
                            <X size={16} aria-hidden="true" />
                        </button>
                    </div>

                    <div className="config-modal-main__scope">
                        {activeGroup === 1 ? (
                            <ModalScopeBar
                                section={state.section}
                                modalMode={state.modalMode}
                                onModeChange={(nextMode) =>
                                    guardAction(() => state.setModalMode(nextMode))
                                }
                                targetCwd={state.effectiveTargetCwd}
                                targetOptions={state.targetOptions}
                                onTargetChange={(nextTarget) =>
                                    guardAction(() => state.setModalTarget(nextTarget))
                                }
                                targetsLoading={targetsLoading}
                                targetsError={targetsError}
                                onRetryTargets={onRetryTargets}
                                isDiverged={state.isDiverged}
                                outerTargetLabel={outerTargetLabel}
                                onSyncWithOuter={() => guardAction(state.syncWithOuter)}
                                onManageAssociations={onManageAssociations}
                                onJumpSection={(nextSection) =>
                                    guardAction(() => state.setSection(nextSection))
                                }
                            />
                        ) : (
                            <ScopeNatureBanner group={activeGroup} />
                        )}
                    </div>

                    <div className="config-modal-main__content" key={state.section}>
                        {renderSection(state.section)}
                    </div>
                </div>
            </div>
            <ConfirmModal
                open={pendingAction !== null}
                title={t("configModal.unsavedTitle")}
                message={t("configModal.unsavedBody")}
                confirmLabel={t("configModal.unsavedDiscard")}
                cancelLabel={t("configModal.unsavedStay")}
                tone="danger"
                onCancel={() => setPendingAction(null)}
                onConfirm={() => {
                    const action = pendingAction;
                    setPendingAction(null);
                    onDiscardUnsaved?.();
                    action?.();
                }}
            />
        </Modal>
    );
}
