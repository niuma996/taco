/**
 * useRightPanel — single right-side slot state shared by tasks, file tree, subagent panels (mutual exclusion enforced by state shape, not three booleans).
 * Width persisted as share of chat area (ratio), consistent across display sizes.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { readPersistedRightPanelRatio, writePersistedRightPanelRatio } from "../lib/clientSettings";
import {
    chatAreaWidth,
    clampPanelRatio,
    minPanelRatio,
    panelWidthPx,
    RIGHT_PANEL_DEFAULT_RATIO,
    RIGHT_PANEL_MAX_RATIO,
} from "../lib/rightPanelWidth";
import { holdTransitionSuppressed } from "./primitives/resizeTransition";
import { type DragHandleProps, useDragResize } from "./primitives/useDragResize";

type RightPanelKind = "none" | "tasks" | "files" | "subagents" | "botConfig" | "checkpoints";

/** The view that owns the right panel. The other views bring their own panes. */
const PANEL_OWNING_VIEW = "chat";

/** Keyboard step in share units; Shift jumps five times as far. */
const KEY_STEP = 0.02;
const KEY_STEP_FAST = 0.05;
const formatSharePercent = (value: number) => Math.round(value * 100);
const persistRightPanelRatio = (value: number) =>
    writePersistedRightPanelRatio(Math.round(value * 1e4) / 1e4);

export interface UseRightPanelApi {
    panel: RightPanelKind;
    toggle: (kind: Exclude<RightPanelKind, "none">) => void;
    close: () => void;
    /** Opens unconditionally; auto-open must not toggle an open panel closed. */
    show: (kind: Exclude<RightPanelKind, "none">) => void;
    /** Rendered width in px, derived from the share and the current chat area. */
    width: number;
    resizeHandleProps: DragHandleProps;
}

export function useRightPanel(
    sidebarCollapsed = false,
    activeView: string = PANEL_OWNING_VIEW,
): UseRightPanelApi {
    const [panel, setPanel] = useState<RightPanelKind>("none");

    // The panel belongs to the view that opened it. The other views bring
    // their own panes, so a panel left open beside them shows as a leftover —
    // and the layout keeps reserving its slot even where nothing is drawn.
    useEffect(() => {
        if (activeView !== PANEL_OWNING_VIEW) setPanel("none");
    }, [activeView]);

    const toggle = useCallback((kind: Exclude<RightPanelKind, "none">) => {
        setPanel((current) => (current === kind ? "none" : kind));
    }, []);

    const close = useCallback(() => setPanel("none"), []);
    const show = useCallback((kind: Exclude<RightPanelKind, "none">) => setPanel(kind), []);

    // The share resolves against the live viewport, so the rendered width has
    // to be recomputed when it changes. Resize events are coalesced into one
    // frame so a window drag does not re-render the app per event.
    const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
    useEffect(() => {
        let frame = 0;
        // The panel width follows the viewport, so a resize re-derives it on
        // every frame of the drag. Animating each of those leaves the panel
        // trailing the window edge, so the transition is dropped for the
        // whole resize and restored once it settles.
        let release: (() => void) | null = null;
        let settle = 0;
        const onResize = () => {
            if (release === null) release = holdTransitionSuppressed();
            window.clearTimeout(settle);
            settle = window.setTimeout(() => {
                release?.();
                release = null;
            }, 120);
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => setViewportWidth(window.innerWidth));
        };
        window.addEventListener("resize", onResize);
        return () => {
            window.removeEventListener("resize", onResize);
            cancelAnimationFrame(frame);
            window.clearTimeout(settle);
            release?.();
        };
    }, []);

    const chatArea = chatAreaWidth(viewportWidth, sidebarCollapsed);

    const [initialRatio] = useState(
        () => readPersistedRightPanelRatio() ?? RIGHT_PANEL_DEFAULT_RATIO,
    );

    const clamp = useCallback((raw: number) => clampPanelRatio(raw, chatArea), [chatArea]);

    const { width: ratio, handleProps: resizeHandleProps } = useDragResize({
        initial: initialRatio,
        min: 0,
        max: RIGHT_PANEL_MAX_RATIO,
        clamp,
        pixelsPerUnit: chatArea,
        step: KEY_STEP,
        stepFast: KEY_STEP_FAST,
        ariaValue: formatSharePercent,
        // Announce the range the layout actually allows, not the hard bounds:
        // the floor moves with the chat area, so the reachable minimum is
        // minPanelRatio, never the 0 the hard clamp accepts.
        ariaMin: minPanelRatio(chatArea),
        resetTo: RIGHT_PANEL_DEFAULT_RATIO,
        // The request is stored, not the clamped value: the 250px floor is a
        // property of the current layout, not of the user's preference.
        onCommit: persistRightPanelRatio,
    });

    const width = panelWidthPx(ratio, chatArea);
    return useMemo(
        () => ({
            panel,
            toggle,
            close,
            show,
            width,
            resizeHandleProps,
        }),
        [panel, toggle, close, show, width, resizeHandleProps],
    );
}
