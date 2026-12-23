/**
 * PaneSearch — magnifier button that slides out into a filter box (shared by PaneHeader and SubagentPanel).
 * Owns open/closed state and reports it up because caller hides its title row while expanded.
 */

import { Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n/useI18n";
import { IconButton } from "./ui/IconButton";
import { SearchInput } from "./ui/SearchInput";

export interface PaneSearchProps {
    query: string;
    initiallyOpen?: boolean;
    onQueryChange: (q: string) => void;
    onOpenChange?: (open: boolean) => void;
}

export function PaneSearch({
    query,
    initiallyOpen = false,
    onQueryChange,
    onOpenChange,
}: PaneSearchProps) {
    const { t } = useT();
    const [open, setOpen] = useState(initiallyOpen);
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (open) inputRef.current?.focus();
    }, [open]);

    const setNext = (next: boolean) => {
        setOpen(next);
        onOpenChange?.(next);
    };
    // Closing clears the query so the next open starts from the full list.
    const close = () => {
        setNext(false);
        onQueryChange("");
    };

    return (
        <div className={`pane-search${open ? " open" : ""}`}>
            <div className={`pane-search-input-wrap${open ? " open" : ""}`} aria-hidden={!open}>
                <SearchInput
                    size="sm"
                    inputRef={inputRef}
                    value={query}
                    onValueChange={onQueryChange}
                    onKeyDown={(e) => {
                        if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            close();
                        }
                    }}
                    placeholder={t("pane.searchPlaceholder")}
                    aria-label={t("pane.searchLabel")}
                    clearLabel={t("pane.clearSearch")}
                    tabIndex={open ? 0 : -1}
                    className="pane-search-input"
                />
            </div>
            <IconButton
                size="sm"
                className={`pane-search-toggle${open ? " active" : ""}`}
                onClick={() => (open ? close() : setNext(true))}
                aria-label={t("pane.searchLabel")}
                aria-expanded={open}
            >
                <Search size={14} aria-hidden="true" />
            </IconButton>
        </div>
    );
}
