/**
 * useConfigModalState — decoupled state machine for unified Configuration Center modal.
 * Opening snapshots outer mode/target (unless overridden); switching mode/target inside modal mutates modal-local state only, never outer chat/sidebar/active conversation.
 * isDiverged flags Group 1 drift from outer target; syncWithOuter() snaps back in one click.
 */

import type { BotProfile, ImConversationEntry } from "@taco-ai/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConfigurationScope } from "../lib/configurationScope";
import type { WorkspaceMode } from "../lib/conversationMode";
import { useStableCallback } from "./primitives/useStableCallback";
import {
    buildConfigurationTargetOptions,
    type ConfigurationTargetOption,
} from "./useConfigurationScope";

export type ConfigModalSection =
    | "agents"
    | "skills"
    | "memory"
    | "tools"
    | "mcp"
    | "plugins"
    | "channels"
    | "schedules"
    | "models"
    | "context"
    | "permissions"
    | "appearance"
    | "debug";

type ConfigModalFocus =
    | {
          section: "agents" | "skills";
          scope: ConfigurationScope;
          dir?: string;
          seq: number;
      }
    | {
          section: "schedules";
          jobId?: string;
          openOverview?: boolean;
          seq: number;
      };

type ConfigModalFocusRequest = ConfigModalFocus extends infer Focus
    ? Focus extends { seq: number }
        ? Omit<Focus, "seq">
        : never
    : never;

interface ConfigModalOpenOptions {
    section: ConfigModalSection;
    mode?: WorkspaceMode;
    targetCwd?: string;
    focus?: ConfigModalFocusRequest;
}

export function configSectionGroup(section: ConfigModalSection): 1 | 2 | 3 {
    if (
        section === "agents" ||
        section === "skills" ||
        section === "memory" ||
        section === "tools" ||
        section === "schedules"
    ) {
        return 1;
    }
    if (section === "mcp" || section === "plugins" || section === "channels") {
        return 2;
    }
    return 3;
}

function isScopedConfigSection(section: ConfigModalSection): boolean {
    return configSectionGroup(section) === 1;
}

export interface UseConfigModalStateInput {
    outerMode: WorkspaceMode;
    outerTargetCwd: string | undefined;
    workspaces: Record<string, unknown>;
    hiddenWorkspaceCwds?: ReadonlySet<string>;
    conversations: readonly ImConversationEntry[] | null;
    bots?: readonly BotProfile[];
    /** Enable global ⌘, / Ctrl+, shortcut to toggle the modal. Defaults to true. */
    enableShortcut?: boolean;
    /** Invoked right before ⌘, opens the modal (e.g. to dismiss open topbar popovers). */
    onBeforeShortcutOpen?: () => void;
    /** Prevent ⌘, from closing the modal directly (e.g. while unsaved edits exist). */
    blockShortcutClose?: boolean;
}

export interface ConfigModalState {
    open: boolean;
    section: ConfigModalSection;
    modalMode: WorkspaceMode;
    targetOptions: ConfigurationTargetOption[];
    /** True when targetCwd is selectable for `mode` in this modal (excludes hidden worktrees). */
    canLocateTarget: (mode: WorkspaceMode, targetCwd: string) => boolean;
    effectiveTargetCwd: string | undefined;
    isDiverged: boolean;
    focus: ConfigModalFocus | null;
    /** Incremented when ⌘, requests closing while `blockShortcutClose` is true. */
    closeRequestSeq?: number;
    openModal: (options: ConfigModalOpenOptions) => void;
    closeModal: () => void;
    setSection: (section: ConfigModalSection) => void;
    setModalMode: (mode: WorkspaceMode) => void;
    setModalTarget: (cwd: string) => void;
    syncWithOuter: () => void;
}

export function useConfigModalState({
    outerMode,
    outerTargetCwd,
    workspaces,
    hiddenWorkspaceCwds,
    conversations,
    bots,
    enableShortcut = true,
    onBeforeShortcutOpen,
    blockShortcutClose = false,
}: UseConfigModalStateInput): ConfigModalState {
    const [open, setOpen] = useState(false);
    const [closeRequestSeq, setCloseRequestSeq] = useState(0);
    const [section, setSectionState] = useState<ConfigModalSection>("models");
    const [modalMode, setModalModeState] = useState<WorkspaceMode>(outerMode);
    const [modalTargets, setModalTargets] = useState<Partial<Record<WorkspaceMode, string>>>(() =>
        outerTargetCwd ? { [outerMode]: outerTargetCwd } : {},
    );
    const [focus, setFocus] = useState<ConfigModalFocus | null>(null);
    const focusSeqRef = useRef(0);

    // Key options off workspace ids rather than the whole map reference so
    // streaming message updates do not rebuild target options or openModal.
    const workspaceKeysSig = Object.keys(workspaces).join("\0");
    const workspaceKeyShell = useMemo<Record<string, unknown>>(() => {
        const shell: Record<string, unknown> = {};
        if (workspaceKeysSig) {
            for (const key of workspaceKeysSig.split("\0")) shell[key] = true;
        }
        return shell;
    }, [workspaceKeysSig]);

    const optionsByMode = useMemo<Record<WorkspaceMode, ConfigurationTargetOption[]>>(
        () => ({
            workspace: buildConfigurationTargetOptions({
                mode: "workspace",
                activeCwd: outerMode === "workspace" ? outerTargetCwd : undefined,
                workspaces: workspaceKeyShell,
                hiddenWorkspaceCwds,
                conversations,
                bots,
            }),
            im: buildConfigurationTargetOptions({
                mode: "im",
                activeCwd: outerMode === "im" ? outerTargetCwd : undefined,
                workspaces: workspaceKeyShell,
                hiddenWorkspaceCwds,
                conversations,
                bots,
            }),
            bot: buildConfigurationTargetOptions({
                mode: "bot",
                activeCwd: outerMode === "bot" ? outerTargetCwd : undefined,
                workspaces: workspaceKeyShell,
                hiddenWorkspaceCwds,
                conversations,
                bots,
            }),
        }),
        [outerMode, outerTargetCwd, workspaceKeyShell, hiddenWorkspaceCwds, conversations, bots],
    );

    const targetOptions = optionsByMode[modalMode];
    const canLocateTarget = useCallback(
        (mode: WorkspaceMode, targetCwd: string) =>
            optionsByMode[mode].some((option) => option.value === targetCwd),
        [optionsByMode],
    );

    const resolveTargetForMode = useCallback(
        (
            mode: WorkspaceMode,
            preferred: string | undefined,
            rememberedMap: Partial<Record<WorkspaceMode, string>>,
        ): string | undefined => {
            const list = optionsByMode[mode];
            if (preferred && list.some((opt) => opt.value === preferred)) return preferred;
            const remembered = rememberedMap[mode];
            if (remembered && list.some((opt) => opt.value === remembered)) return remembered;
            if (mode === outerMode && outerTargetCwd) {
                if (list.some((opt) => opt.value === outerTargetCwd)) return outerTargetCwd;
            }
            return list[0]?.value ?? preferred;
        },
        [optionsByMode, outerMode, outerTargetCwd],
    );

    const effectiveTargetCwd = useMemo(
        () => resolveTargetForMode(modalMode, modalTargets[modalMode], modalTargets),
        [modalMode, modalTargets, resolveTargetForMode],
    );

    const openModal = useStableCallback((opts: ConfigModalOpenOptions) => {
        const nextMode = opts.mode ?? outerMode;
        const nextTarget =
            opts.targetCwd ??
            (nextMode === outerMode ? outerTargetCwd : optionsByMode[nextMode][0]?.value);
        setSectionState(opts.section);
        setModalModeState(nextMode);
        setModalTargets((prev) => ({
            ...prev,
            ...(nextTarget ? { [nextMode]: nextTarget } : {}),
        }));
        if (opts.focus) {
            setFocus({
                ...opts.focus,
                seq: ++focusSeqRef.current,
            });
        } else {
            setFocus(null);
        }
        setOpen(true);
    });

    const closeModal = useCallback(() => {
        setOpen(false);
        setFocus(null);
    }, []);

    const setSection = useCallback((next: ConfigModalSection) => {
        setSectionState(next);
        setFocus((prev) => (prev && prev.section !== next ? null : prev));
    }, []);

    const setModalMode = useCallback((nextMode: WorkspaceMode) => {
        setModalModeState(nextMode);
        setFocus(null);
    }, []);

    const setModalTarget = useCallback(
        (cwd: string) => {
            setModalTargets((prev) => ({ ...prev, [modalMode]: cwd }));
            setFocus(null);
        },
        [modalMode],
    );

    const syncWithOuter = useCallback(() => {
        setModalModeState(outerMode);
        setModalTargets((prev) => ({
            ...prev,
            ...(outerTargetCwd ? { [outerMode]: outerTargetCwd } : {}),
        }));
        setFocus(null);
    }, [outerMode, outerTargetCwd]);

    useEffect(() => {
        if (!enableShortcut) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key === ",") {
                // Never close or steal focus while a nested modal (e.g. AgentForm,
                // SkillForm, ConfirmModal) is active on top of ConfigModal.
                if (document.querySelector('[data-modal-layer="nested"]')) return;
                event.preventDefault();
                if (open) {
                    if (blockShortcutClose) {
                        setCloseRequestSeq((n) => n + 1);
                    } else {
                        setOpen(false);
                        setFocus(null);
                    }
                    return;
                }
                onBeforeShortcutOpen?.();
                setModalModeState(outerMode);
                if (outerTargetCwd) {
                    setModalTargets((cur) => ({ ...cur, [outerMode]: outerTargetCwd }));
                }
                setOpen(true);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [enableShortcut, open, blockShortcutClose, onBeforeShortcutOpen, outerMode, outerTargetCwd]);

    const isDiverged = useMemo(() => {
        if (!isScopedConfigSection(section)) return false;
        if (modalMode !== outerMode) return true;
        // Workspace tools are uniform across folders, so target folder doesn't diverge.
        if (section === "tools" && modalMode === "workspace") return false;
        // When the outer chat has no single scoped target (e.g. a Bot Group),
        // inspecting any concrete target inside the modal is decoupled from outer.
        if (!outerTargetCwd) return Boolean(effectiveTargetCwd);
        return Boolean(effectiveTargetCwd && effectiveTargetCwd !== outerTargetCwd);
    }, [section, modalMode, outerMode, outerTargetCwd, effectiveTargetCwd]);

    return useMemo(
        () => ({
            open,
            section,
            modalMode,
            targetOptions,
            canLocateTarget,
            effectiveTargetCwd,
            isDiverged,
            focus,
            closeRequestSeq,
            openModal,
            closeModal,
            setSection,
            setModalMode,
            setModalTarget,
            syncWithOuter,
        }),
        [
            open,
            section,
            modalMode,
            targetOptions,
            canLocateTarget,
            effectiveTargetCwd,
            isDiverged,
            focus,
            closeRequestSeq,
            openModal,
            closeModal,
            setSection,
            setModalMode,
            setModalTarget,
            syncWithOuter,
        ],
    );
}
