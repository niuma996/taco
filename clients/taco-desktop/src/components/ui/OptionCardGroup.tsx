import { Check } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";

interface OptionCardItem<T extends string> {
    value: T;
    label: string;
    icon: ReactNode;
    description?: string;
    /** The card cannot be chosen; the description explains why. */
    disabled?: boolean;
}

export interface OptionCardGroupProps<T extends string> {
    label: string;
    value: T;
    items: readonly OptionCardItem<T>[];
    onValueChange: (value: T) => void;
    disabled?: boolean;
}

/** Controlled single-choice cards with roving focus and arrow-key selection. */
export function OptionCardGroup<T extends string>({
    label,
    value,
    items,
    onValueChange,
    disabled,
}: OptionCardGroupProps<T>) {
    if (items.length === 0) return null;

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        // Disabled cards are not focusable, so the roving focus skips them.
        const entries = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]"),
        )
            .map((card, index) => ({ card, item: items[index] }))
            .filter((entry) => entry.item && !entry.card.disabled);
        if (entries.length === 0) return;
        const focused = entries.findIndex(
            (entry) => entry.card === event.currentTarget.ownerDocument.activeElement,
        );
        const selected = entries.findIndex((entry) => entry.item.value === value);
        const current = focused >= 0 ? focused : Math.max(0, selected);
        const next =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? entries.length - 1
                  : (current + (event.key === "ArrowRight" ? 1 : -1) + entries.length) %
                    entries.length;
        const target = entries[next];
        if (target) {
            target.card.focus();
            onValueChange(target.item.value);
        }
    };

    // When the stored value belongs to a disabled card (e.g. a saved channel
    // startup preference after unbinding every channel), keep roving focus
    // reachable on the first enabled card instead of stranding tabIndex=0 on
    // a disabled button.
    const selectedItem = items.find((item) => item.value === value);
    const focusableValue =
        selectedItem && !selectedItem.disabled
            ? selectedItem.value
            : items.find((item) => !item.disabled)?.value;

    return (
        <div
            className="ui-option-card-group"
            role="radiogroup"
            aria-label={label}
            onKeyDown={onKeyDown}
        >
            {items.map((item) => {
                const selected = item.value === value;
                const itemDisabled = disabled || Boolean(item.disabled);
                return (
                    // biome-ignore lint/a11y/useSemanticElements: card radios need a composite layout; remove if this primitive adopts native input+label markup
                    <button
                        key={item.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={!itemDisabled && item.value === focusableValue ? 0 : -1}
                        disabled={itemDisabled}
                        className="ui-option-card"
                        onClick={() => onValueChange(item.value)}
                    >
                        <span className="ui-option-card__icon" aria-hidden="true">
                            {item.icon}
                        </span>
                        <span className="ui-option-card__text">
                            <span className="ui-option-card__label">{item.label}</span>
                            {item.description && (
                                <span className="ui-option-card__description">
                                    {item.description}
                                </span>
                            )}
                        </span>
                        <span className="ui-option-card__check" aria-hidden="true">
                            {selected && <Check size={14} />}
                        </span>
                    </button>
                );
            })}
        </div>
    );
}
