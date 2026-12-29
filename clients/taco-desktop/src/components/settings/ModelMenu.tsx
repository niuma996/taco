/**
 * ModelMenu — searchable popover listing selectable models grouped by provider,
 * with an optional thinking-level slider at the bottom (chat-input scenario).
 *
 * Uses Radix Popover for portal escape (avoiding overflow clipping in panes),
 * collision flipping, Escape/outside-click dismissal, and focus restoration.
 */

import * as Popover from "@radix-ui/react-popover";
import type { ThinkingLevel } from "@taco-ai/protocol";
import { Check } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/useI18n.ts";
import { Divider } from "../ui/Divider.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import type { ModelOption, ModelSelection } from "./ModelPicker";
import { ProviderIcon } from "./ProviderIcon.tsx";
import { ThinkingSlider } from "./ThinkingSlider";

type MenuEntry = { readonly kind: "clear" } | { readonly kind: "model"; readonly opt: ModelOption };

interface ModelMenuProps {
    /** Currently selected model; `undefined` = none (shows "Select a model" placeholder). */
    value: ModelSelection | undefined;
    options: ModelOption[];
    onModelChange: (next: ModelSelection) => void;
    disabled?: boolean;
    pendingNote?: boolean;
    /** Fired when the user is about to open the dropdown. Callers use this to trigger a model-list refetch. */
    onOpen?: () => void;
    /** When provided, the popover also renders a thinking-level slider at the bottom (chat-input scenario). */
    thinkingValue?: ThinkingLevel;
    onThinkingChange?: (next: ThinkingLevel) => void;
    /** Label of the "no model" entry. Paired with `onClear` it adds a leading item
     *  that clears the selection; the trigger shows this label while nothing is
     *  selected, instead of the "select a model" placeholder. */
    clearLabel?: string;
    /** Clears the selection. Only meaningful together with `clearLabel`. */
    onClear?: () => void;
    /** Popover placement: up (default; chat input) or down (settings pane — its top
     * space is too tight for an upward expand, and the pane overflow would clip it). */
    placement?: "up" | "down";
    /** Chat-input variant: flat borderless pill sized to its content. */
    compact?: boolean;
}

export function ModelMenu(props: ModelMenuProps) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [highlightedIndex, setHighlightedIndex] = useState(0);
    const listId = useId();
    const searchInputRef = useRef<HTMLInputElement>(null);
    const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
    const keyboardNavRef = useRef(false);
    const { t } = useT();

    const placement = props.placement ?? "up";
    const current = props.value
        ? props.options.find(
              (o) => o.provider === props.value?.provider && o.id === props.value?.id,
          )
        : undefined;
    // A configured model that is no longer in the catalog still has to be
    // visible, so fall back to its id before giving up on a label.
    const label =
        current?.name ??
        current?.id ??
        props.value?.id ??
        props.clearLabel ??
        t("modelMenu.selectModel");
    const canClear = props.clearLabel !== undefined && props.onClear !== undefined;

    // Search matches id, display name, and provider id (case-insensitive).
    const q = query.trim().toLowerCase();
    const groups = useMemo(() => {
        const filtered =
            q === ""
                ? props.options
                : props.options.filter(
                      (o) =>
                          o.id.toLowerCase().includes(q) ||
                          (o.name ?? "").toLowerCase().includes(q) ||
                          o.provider.toLowerCase().includes(q),
                  );
        // Group by provider, preserving option order within each group.
        const map = new Map<string, ModelOption[]>();
        for (const opt of filtered) {
            const list = map.get(opt.provider);
            if (list) list.push(opt);
            else map.set(opt.provider, [opt]);
        }
        return map;
    }, [props.options, q]);

    const { entries, indexByKey } = useMemo(() => {
        const list: MenuEntry[] = [];
        const indices = new Map<string, number>();
        if (canClear) {
            indices.set("__clear__", list.length);
            list.push({ kind: "clear" });
        }
        for (const opts of groups.values()) {
            for (const opt of opts) {
                indices.set(`${opt.provider}|${opt.id}`, list.length);
                list.push({ kind: "model", opt });
            }
        }
        return { entries: list, indexByKey: indices };
    }, [canClear, groups]);

    const activeIndex =
        entries.length === 0 ? -1 : Math.min(Math.max(highlightedIndex, 0), entries.length - 1);

    function bindItemRef(idx: number) {
        return (node: HTMLButtonElement | null) => {
            if (node) itemRefs.current.set(idx, node);
            else itemRefs.current.delete(idx);
        };
    }

    function moveHighlight(nextIndex: number) {
        if (nextIndex === activeIndex) return;
        keyboardNavRef.current = true;
        setHighlightedIndex(nextIndex);
    }

    function handleOpenChange(next: boolean) {
        if (next) {
            props.onOpen?.();
            const selectedIdx = entries.findIndex((entry) =>
                entry.kind === "clear"
                    ? props.value === undefined
                    : props.value !== undefined &&
                      entry.opt.provider === props.value.provider &&
                      entry.opt.id === props.value.id,
            );
            setHighlightedIndex(Math.max(selectedIdx, 0));
        } else {
            keyboardNavRef.current = false;
            setQuery("");
        }
        setOpen(next);
    }

    function selectEntry(entry: MenuEntry) {
        if (entry.kind === "clear") {
            props.onClear?.();
        } else {
            props.onModelChange({
                provider: entry.opt.provider,
                id: entry.opt.id,
            });
        }
        handleOpenChange(false);
    }

    function handleContentKeyDown(e: KeyboardEvent<HTMLDivElement>) {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (entries.length === 0) return;

        const inSearchInput = e.target === searchInputRef.current;
        const inMenuItem =
            e.target instanceof HTMLElement && e.target.getAttribute("role") === "menuitemradio";
        if (!inSearchInput && !inMenuItem) return;

        if (e.key === "ArrowDown") {
            e.preventDefault();
            moveHighlight((activeIndex + 1) % entries.length);
            return;
        }
        if (e.key === "ArrowUp") {
            e.preventDefault();
            moveHighlight((activeIndex - 1 + entries.length) % entries.length);
            return;
        }
        if (e.key === "Home" || e.key === "End") {
            if (inSearchInput && query.length > 0) return;
            e.preventDefault();
            moveHighlight(e.key === "Home" ? 0 : entries.length - 1);
            return;
        }
        if (e.key === "Enter" && inSearchInput && activeIndex >= 0) {
            const target = entries[activeIndex];
            if (!target) return;
            e.preventDefault();
            selectEntry(target);
        }
    }

    useEffect(() => {
        if (!open || !keyboardNavRef.current || activeIndex < 0) return;
        keyboardNavRef.current = false;
        itemRefs.current.get(activeIndex)?.scrollIntoView?.({ block: "nearest" });
    }, [open, activeIndex]);

    const clearIdx = indexByKey.get("__clear__") ?? -1;

    return (
        <div className="model-menu">
            <Popover.Root open={open} onOpenChange={handleOpenChange}>
                <Popover.Trigger asChild>
                    <button
                        type="button"
                        className={`prompt-button model-trigger${props.compact ? " model-trigger--compact" : ""}`}
                        aria-haspopup="menu"
                        disabled={props.disabled}
                        title={props.pendingNote ? t("modelMenu.takesEffectNextTurn") : undefined}
                    >
                        <span className="model-trigger-label">{label}</span>
                        {props.value?.provider && (
                            <>
                                {/* Flex gap separates the two visually; this space only
                                    keeps the button's text readable when copied. */}{" "}
                                <span className="model-trigger-provider">
                                    · {props.value.provider}
                                </span>
                            </>
                        )}
                    </button>
                </Popover.Trigger>
                <Popover.Portal>
                    <Popover.Content
                        className="ui-menu model-menu-popup"
                        role="menu"
                        side={placement === "down" ? "bottom" : "top"}
                        sideOffset={6}
                        align="start"
                        collisionPadding={8}
                        onKeyDown={handleContentKeyDown}
                    >
                        <div className="model-menu-search">
                            <TextInput
                                ref={searchInputRef}
                                type="text"
                                value={query}
                                placeholder={t("modelMenu.search")}
                                aria-controls={listId}
                                aria-activedescendant={
                                    activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined
                                }
                                autoFocus
                                onChange={(e) => {
                                    setQuery(e.target.value);
                                    setHighlightedIndex(0);
                                }}
                            />
                        </div>
                        <div id={listId} className="model-menu-scroll">
                            {canClear && clearIdx >= 0 && (
                                <>
                                    <div className="model-menu-section">
                                        <button
                                            ref={bindItemRef(clearIdx)}
                                            id={`${listId}-opt-${clearIdx}`}
                                            type="button"
                                            role="menuitemradio"
                                            aria-checked={props.value === undefined}
                                            data-highlighted={
                                                clearIdx === activeIndex ? "" : undefined
                                            }
                                            className="ui-menu-item"
                                            onMouseEnter={() => {
                                                keyboardNavRef.current = false;
                                                setHighlightedIndex(clearIdx);
                                            }}
                                            onClick={() => selectEntry({ kind: "clear" })}
                                        >
                                            <span className="ui-menu-label">
                                                {props.clearLabel}
                                            </span>
                                            {props.value === undefined && (
                                                <Check size={14} aria-hidden="true" />
                                            )}
                                        </button>
                                    </div>
                                    <Divider tone="section" className="model-menu-divider" />
                                </>
                            )}
                            <div className="model-menu-section">
                                {groups.size === 0 && (
                                    <div className="model-menu-empty">{t("modelMenu.noMatch")}</div>
                                )}
                                {[...groups.entries()].map(([provider, opts]) => (
                                    <div key={provider} className="model-menu-group">
                                        <div className="model-menu-group-header">
                                            <ProviderIcon
                                                providerId={provider}
                                                name={provider}
                                                size={12}
                                            />
                                            <span>{provider}</span>
                                        </div>
                                        {opts.map((opt) => {
                                            const key = `${opt.provider}|${opt.id}`;
                                            const idx = indexByKey.get(key) ?? -1;
                                            const selected =
                                                props.value !== undefined &&
                                                opt.provider === props.value.provider &&
                                                opt.id === props.value.id;
                                            return (
                                                <button
                                                    ref={bindItemRef(idx)}
                                                    key={key}
                                                    id={`${listId}-opt-${idx}`}
                                                    type="button"
                                                    role="menuitemradio"
                                                    aria-checked={selected}
                                                    data-highlighted={
                                                        idx === activeIndex ? "" : undefined
                                                    }
                                                    className="ui-menu-item"
                                                    onMouseEnter={() => {
                                                        keyboardNavRef.current = false;
                                                        setHighlightedIndex(idx);
                                                    }}
                                                    onClick={() =>
                                                        selectEntry({ kind: "model", opt })
                                                    }
                                                >
                                                    <span className="ui-menu-label">
                                                        {opt.name ?? opt.id}
                                                    </span>
                                                    {selected && (
                                                        <Check size={14} aria-hidden="true" />
                                                    )}
                                                </button>
                                            );
                                        })}
                                    </div>
                                ))}
                            </div>
                            {props.thinkingValue !== undefined && props.onThinkingChange && (
                                <>
                                    <Divider tone="section" className="model-menu-divider" />
                                    <div className="model-menu-section">
                                        <div className="model-menu-header">
                                            {t("modelMenu.thinkingSection")}
                                        </div>
                                        <ThinkingSlider
                                            value={props.thinkingValue}
                                            onChange={props.onThinkingChange}
                                            disabled={props.disabled}
                                        />
                                    </div>
                                </>
                            )}
                        </div>
                    </Popover.Content>
                </Popover.Portal>
            </Popover.Root>
        </div>
    );
}
