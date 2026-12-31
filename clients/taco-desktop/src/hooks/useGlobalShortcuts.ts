/**
 * useGlobalShortcuts — app-shell keyboard shortcuts for common navigation and
 * run interruption without interfering with dialogs, menus, or IME input.
 */

import { useEffect, useRef } from "react";

const DOUBLE_ESC_WINDOW_MS = 500;

interface GlobalShortcutsOptions {
    readonly onNewSession: () => void;
    readonly onToggleSidebar: () => void;
    readonly onFocusSearch: () => void;
    readonly onJumpNextBlocked?: () => void;
    readonly canAbort: () => boolean;
    readonly onEscHint: () => void;
    readonly onAbort: () => void;
}

function isEditableInputTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.tagName === "INPUT") return true;
    return target.isContentEditable || target.getAttribute("contenteditable") === "true";
}

function hasOpenOverlayMenu(): boolean {
    return (
        document.querySelector(
            '[data-radix-popper-content-wrapper], [role="menu"], [role="listbox"]',
        ) !== null
    );
}

export function useGlobalShortcuts(options: GlobalShortcutsOptions): void {
    const optionsRef = useRef(options);
    optionsRef.current = options;

    useEffect(() => {
        let lastEscAt = Number.NEGATIVE_INFINITY;

        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.isComposing || event.keyCode === 229 || event.altKey) return;
            if (document.querySelector('[role="dialog"]') !== null) {
                lastEscAt = Number.NEGATIVE_INFINITY;
                return;
            }

            const mod = event.metaKey || event.ctrlKey;
            const key = event.key.toLowerCase();

            if (mod && !event.shiftKey && key === "n") {
                event.preventDefault();
                optionsRef.current.onNewSession();
                return;
            }
            if (mod && !event.shiftKey && key === "b") {
                event.preventDefault();
                optionsRef.current.onToggleSidebar();
                return;
            }
            if (mod && !event.shiftKey && key === "k") {
                event.preventDefault();
                optionsRef.current.onFocusSearch();
                return;
            }
            if (
                mod &&
                event.shiftKey &&
                !event.repeat &&
                key === "j" &&
                optionsRef.current.onJumpNextBlocked
            ) {
                event.preventDefault();
                optionsRef.current.onJumpNextBlocked();
                return;
            }

            if (!mod && !event.shiftKey && event.key === "Escape") {
                if (
                    event.repeat ||
                    event.defaultPrevented ||
                    hasOpenOverlayMenu() ||
                    isEditableInputTarget(event.target)
                ) {
                    return;
                }
                if (!optionsRef.current.canAbort()) {
                    lastEscAt = Number.NEGATIVE_INFINITY;
                    return;
                }
                const now = performance.now();
                if (now - lastEscAt <= DOUBLE_ESC_WINDOW_MS) {
                    lastEscAt = Number.NEGATIVE_INFINITY;
                    event.preventDefault();
                    optionsRef.current.onAbort();
                } else {
                    lastEscAt = now;
                    optionsRef.current.onEscHint();
                }
            }
        };

        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);
}
