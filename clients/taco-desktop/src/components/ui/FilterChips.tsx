import type { KeyboardEvent } from "react";

interface FilterChipsProps<T extends string> {
    label: string;
    value: T;
    onChange: (value: T) => void;
    options: ReadonlyArray<{ value: T; label: string }>;
    className?: string;
}

export function FilterChips<T extends string>({
    label,
    value,
    onChange,
    options,
    className,
}: FilterChipsProps<T>) {
    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        const step =
            event.key === "ArrowRight" || event.key === "ArrowDown"
                ? 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp"
                  ? -1
                  : 0;
        const currentIndex = options.findIndex((option) => option.value === value);
        const index =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? options.length - 1
                  : step === 0
                    ? -1
                    : (currentIndex + step + options.length) % options.length;
        if (index < 0) return;
        event.preventDefault();
        const next = options[index];
        if (!next) return;
        onChange(next.value);
        event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")[index]?.focus();
    };

    return (
        <div className={className ? `ui-filter ${className}` : "ui-filter"}>
            <span className="ui-filter-label">{label}</span>
            <div
                className="ui-filter-chips"
                role="radiogroup"
                aria-label={label}
                onKeyDown={handleKeyDown}
            >
                {options.map((option) => (
                    // biome-ignore lint/a11y/useSemanticElements: pill buttons follow the memory pane's radio-group pattern with roving focus and arrow navigation
                    <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={value === option.value}
                        tabIndex={value === option.value ? 0 : -1}
                        className="ui-filter-chip"
                        onClick={() => onChange(option.value)}
                    >
                        {option.label}
                    </button>
                ))}
            </div>
        </div>
    );
}
