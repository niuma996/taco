/**
 * SearchInput — pill-shaped borderless search field with leading icon and
 * clear button. Unifies sidebar, catalog, and tools toolbar search inputs.
 */
import { Search, X } from "lucide-react";
import type { ComponentPropsWithoutRef, Ref } from "react";

export interface SearchInputProps
    extends Omit<ComponentPropsWithoutRef<"input">, "value" | "onChange" | "size"> {
    value: string;
    onValueChange: (value: string) => void;
    size?: "md" | "sm";
    clearLabel?: string;
    inputRef?: Ref<HTMLInputElement>;
}

export function SearchInput({
    value,
    onValueChange,
    size = "md",
    clearLabel = "Clear search",
    inputRef,
    className,
    placeholder,
    tabIndex,
    ...rest
}: SearchInputProps) {
    const classes = ["ui-search", `ui-search--${size}`, className].filter(Boolean).join(" ");
    return (
        <div className={classes}>
            <Search size={14} className="ui-search__icon" aria-hidden="true" />
            <input
                ref={inputRef}
                type="text"
                className="ui-search__input"
                value={value}
                placeholder={placeholder}
                tabIndex={tabIndex}
                onChange={(event) => onValueChange(event.target.value)}
                {...rest}
            />
            {value.length > 0 && (
                <button
                    type="button"
                    className="ui-search__clear"
                    aria-label={clearLabel}
                    tabIndex={tabIndex}
                    onClick={() => onValueChange("")}
                >
                    <X size={12} aria-hidden="true" />
                </button>
            )}
        </div>
    );
}
