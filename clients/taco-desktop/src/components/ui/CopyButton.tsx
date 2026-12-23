/**
 * CopyButton — shared clipboard button (idle/copied/failed icon swap) used by code-block headers and MessageMeta.
 * Uses shared writeToClipboard helper (navigator.clipboard + hidden-textarea execCommand fallback). labels prop required so ui/ stays free of i18n coupling.
 */

import { Check, Copy, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { writeToClipboard } from "../../lib/clipboard";
import { IconSwap } from "./IconSwap.tsx";

export type CopyState = "idle" | "copied" | "failed";

interface CopyButtonLabels {
    /** aria-label + initial title. */
    idle: string;
    /** title shown briefly after a successful copy. */
    copied: string;
    /** title shown briefly after a failed copy (navigator.clipboard unavailable
     *  and the execCommand fallback also returned false). */
    failed: string;
}

export interface CopyButtonProps {
    value: string;
    /** Applied to the <button>; consumers pick their own icon-button shape. */
    className?: string;
    labels: CopyButtonLabels;
    /** How long the copied/failed state lingers before reverting. */
    resetMs?: number;
}

/**
 * Write `value` to the clipboard, preferring `navigator.clipboard` and falling
 * back to a hidden-textarea + `execCommand("copy")` for environments where
 * the clipboard API is unavailable (older WebViews, Tauri without clipboard
 * permission).
 */
export function CopyButton({ value, className, labels, resetMs = 1500 }: CopyButtonProps) {
    const [state, setState] = useState<CopyState>("idle");
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(
        () => () => {
            if (timerRef.current !== null) clearTimeout(timerRef.current);
        },
        [],
    );

    const handleClick = async () => {
        const ok = await writeToClipboard(value);
        setState(ok ? "copied" : "failed");
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
            setState("idle");
            timerRef.current = null;
        }, resetMs);
    };

    const title =
        state === "copied" ? labels.copied : state === "failed" ? labels.failed : labels.idle;
    return (
        <button
            type="button"
            className={className}
            onClick={handleClick}
            aria-label={labels.idle}
            title={title}
            data-state={state}
        >
            <IconSwap
                icons={[
                    <Copy size={13} key="idle" aria-hidden="true" />,
                    <Check size={13} key="copied" aria-hidden="true" />,
                    <X size={13} key="failed" aria-hidden="true" />,
                ]}
                active={state === "copied" ? 1 : state === "failed" ? 2 : 0}
            />
        </button>
    );
}
