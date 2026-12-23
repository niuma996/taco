/**
 * PaneHeader — fixed (non-scrolling) top strip for list/detail panes (skills, agents, tools, memory).
 * Left: title + count badge; middle: optional children controls; right: PaneSearch toggle.
 * Search omitted when query/onQueryChange absent; everything below the header scrolls independently.
 */

import { useState } from "react";
import { PaneSearch } from "./PaneSearch";
import { Badge } from "./ui/Badge";

export interface PaneHeaderProps {
    title: string;
    /**
     * Total number of filterable items. Count only what the query actually
     * filters — a pinned row that always renders (e.g. Memory's global
     * MEMORY.md) must be excluded from both counts, or a query matching nothing
     * still reports "1/n".
     */
    count: number;
    /**
     * How many of `count` survive the current query. Omit when the pane has no
     * filter; the badge then shows `count` alone. With a query active the badge
     * renders `shownCount/count`.
     */
    shownCount?: number;
    query?: string;
    onQueryChange?: (q: string) => void;
    /**
     * Quiet label rendered right after the count badge, inside the title row.
     * A status that belongs to the whole list (e.g. same-name overrides) goes
     * here rather than above the list, where appearing and disappearing would
     * push every row down.
     */
    note?: React.ReactNode;
    /** Extra controls rendered between the badge and the search box. */
    children?: React.ReactNode;
}

export function PaneHeader({
    title,
    count,
    shownCount,
    query,
    onQueryChange,
    note,
    children,
}: PaneHeaderProps) {
    const searchable = query !== undefined && onQueryChange !== undefined;

    const [searchOpen, setSearchOpen] = useState(false);

    const filtering = searchable && query.trim() !== "";

    return (
        <div className="pane-header">
            {/* Title + count give way to the search box while searching, so the
                input gets the whole row instead of a cramped corner. */}
            {!searchOpen && (
                <span className="pane-header-title">
                    {title}
                    <Badge size="xs" tone="accent" tabular>
                        {filtering && shownCount !== undefined ? `${shownCount}/${count}` : count}
                    </Badge>
                    {note}
                </span>
            )}
            <span className={`pane-header-actions${searchOpen ? " searching" : ""}`}>
                {children}
                {searchable && (
                    <PaneSearch
                        query={query}
                        onQueryChange={onQueryChange}
                        onOpenChange={setSearchOpen}
                    />
                )}
            </span>
        </div>
    );
}
