/**
 * SegmentedControl — pill-shaped segmented selector with a sliding active thumb.
 * Supports topbar/modal 3-state switchers (size="md" with optional mode dots)
 * and compact inline policy pickers (size="mini" with semantic ok/danger fills).
 */
import {
    Fragment,
    type KeyboardEvent,
    useCallback,
    useLayoutEffect,
    useRef,
    useState,
} from "react";
import { Tooltip } from "./Tooltip";

type SegmentedDotTone = "workspace" | "im" | "bot";
type SegmentedActiveTone = "default" | "ok" | "danger";

export interface SegmentedOption<T extends string> {
    value: T;
    label: string;
    dotTone?: SegmentedDotTone;
    activeTone?: SegmentedActiveTone;
    disabled?: boolean;
    /** Keeps the option focusable/hoverable so a tooltip reason can be read. */
    softDisabled?: boolean;
    tooltip?: string;
    ariaLabel?: string;
    title?: string;
}

export interface SegmentedControlProps<T extends string> {
    label: string;
    value: T;
    options: readonly SegmentedOption<T>[];
    onValueChange: (value: T) => void;
    size?: "md" | "mini";
    className?: string;
}

export function SegmentedControl<T extends string>({
    label,
    value,
    options,
    onValueChange,
    size = "md",
    className,
}: SegmentedControlProps<T>) {
    const trackRef = useRef<HTMLDivElement>(null);
    const [slider, setSlider] = useState<{ left: number; width: number } | null>(null);

    const optionsSignature = options.map((opt) => `${opt.value}:${opt.label}`).join("|");

    const measure = useCallback(() => {
        const track = trackRef.current;
        if (!track || options.length === 0) return;
        const activeBtn = track.querySelector<HTMLButtonElement>(
            `[data-segmented-value="${CSS.escape(value)}"]`,
        );
        if (!activeBtn || activeBtn.offsetWidth === 0) {
            setSlider(null);
            return;
        }
        setSlider({ left: activeBtn.offsetLeft, width: activeBtn.offsetWidth });
    }, [value, options.length]);

    useLayoutEffect(() => {
        // Re-measure whenever option labels or counts change (e.g. language switch).
        void optionsSignature;
        measure();
        const track = trackRef.current;
        if (!track || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(measure);
        observer.observe(track);
        for (const button of track.querySelectorAll("button")) {
            observer.observe(button);
        }
        return () => observer.disconnect();
    }, [measure, optionsSignature]);

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        const enabled = options.filter((opt) => !opt.disabled && !opt.softDisabled);
        if (enabled.length === 0) return;
        event.preventDefault();

        const currentIndex = Math.max(
            0,
            enabled.findIndex((opt) => opt.value === value),
        );
        const nextIndex =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? enabled.length - 1
                  : (currentIndex + (event.key === "ArrowRight" ? 1 : -1) + enabled.length) %
                    enabled.length;
        const nextOpt = enabled[nextIndex];
        if (!nextOpt) return;
        onValueChange(nextOpt.value);
        const btn = trackRef.current?.querySelector<HTMLButtonElement>(
            `[data-segmented-value="${CSS.escape(nextOpt.value)}"]`,
        );
        btn?.focus();
    };

    const activeOption = options.find((opt) => opt.value === value);
    const activeTone = activeOption?.activeTone ?? "default";
    const useSlider = size === "md" && slider !== null;

    return (
        <div
            ref={trackRef}
            role="radiogroup"
            aria-label={label}
            className={`ui-segmented ui-segmented--${size}${className ? ` ${className}` : ""}`}
            onKeyDown={onKeyDown}
        >
            {useSlider && (
                <span
                    className="ui-segmented__slider"
                    aria-hidden="true"
                    style={{
                        width: `${slider.width}px`,
                        transform: `translateX(${slider.left}px)`,
                    }}
                />
            )}
            {options.map((opt) => {
                const active = opt.value === value;
                const inert = Boolean(opt.disabled || opt.softDisabled);
                const toneClass =
                    active && size === "mini" && activeTone !== "default"
                        ? ` ui-segmented__item--${activeTone}`
                        : "";
                const staticActiveClass = active && !useSlider ? " ui-segmented__item--static" : "";
                const button = (
                    // biome-ignore lint/a11y/useSemanticElements: pill segmented control uses radio-group semantics with roving focus and arrow navigation
                    <button
                        type="button"
                        role="radio"
                        aria-checked={active}
                        aria-disabled={inert || undefined}
                        aria-label={opt.ariaLabel}
                        data-disabled={inert ? "true" : undefined}
                        data-segmented-value={opt.value}
                        tabIndex={active ? 0 : -1}
                        disabled={opt.disabled}
                        title={opt.tooltip ? undefined : opt.title}
                        className={`ui-segmented__item${active ? " is-active" : ""}${staticActiveClass}${toneClass}`}
                        onClick={() => {
                            if (!inert) onValueChange(opt.value);
                        }}
                    >
                        {opt.dotTone && (
                            <span
                                className={`ui-mode-dot ui-mode-dot--${opt.dotTone}`}
                                aria-hidden="true"
                            />
                        )}
                        <span className="ui-segmented__label">{opt.label}</span>
                    </button>
                );
                return (
                    <Fragment key={opt.value}>
                        {opt.tooltip ? (
                            <Tooltip label={opt.tooltip} side="bottom">
                                {button}
                            </Tooltip>
                        ) : (
                            button
                        )}
                    </Fragment>
                );
            })}
        </div>
    );
}
