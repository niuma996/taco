/**
 * Clamp — collapses long text to lines with ellipsis; click expands in place.
 * Overflow toggle only shown when overflowing: a clamped box reports equal scrollHeight/clientHeight, so measure full height by lifting clamp then restoring (cap applied from first layout and kept independent of toggle state).
 * Text itself is button label — no i18n strings in ui/.
 */

import {
    type CSSProperties,
    type ReactElement,
    type ReactNode,
    useLayoutEffect,
    useRef,
    useState,
} from "react";

export interface ClampProps {
    children: ReactNode;
    /** Visible lines while collapsed. */
    lines?: number;
    /** Applied to the wrapper, which is the <button> when the text overflows. */
    className?: string;
}

export function Clamp({ children, lines = 5, className }: ClampProps): ReactElement {
    const [expanded, setExpanded] = useState(false);
    const [overflowing, setOverflowing] = useState(false);
    const textRef = useRef<HTMLDivElement>(null);

    // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — the body reads neither `children` nor `lines`, but a streaming text update or a changed line budget must re-measure whether the toggle is still needed.
    useLayoutEffect(() => {
        // Skip while expanded: with the clamp lifted the two heights match, and
        // re-measuring would drop `overflowing` and unmount the toggle mid-read.
        if (expanded) return;
        const el = textRef.current;
        if (!el) return;
        const previous = el.style.webkitLineClamp;
        el.style.webkitLineClamp = "unset";
        const full = el.scrollHeight;
        el.style.webkitLineClamp = previous;
        setOverflowing(full > el.clientHeight + 1);
    }, [children, lines, expanded]);

    const text = (
        <div
            ref={textRef}
            className={expanded ? "ui-clamp__text ui-clamp__text--expanded" : "ui-clamp__text"}
            style={expanded ? undefined : ({ "--ui-clamp-lines": lines } as CSSProperties)}
        >
            {children}
        </div>
    );

    if (!overflowing) return <div className={className}>{text}</div>;
    return (
        <button
            type="button"
            className={className ? `${className} ui-clamp--toggle` : "ui-clamp--toggle"}
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
        >
            {text}
        </button>
    );
}
