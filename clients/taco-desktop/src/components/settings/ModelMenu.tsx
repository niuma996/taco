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
import { useState } from "react";
import { useT } from "../../i18n/useI18n.ts";
import { Divider } from "../ui/Divider.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import type { ModelOption, ModelSelection } from "./ModelPicker";
import { ProviderIcon } from "./ProviderIcon.tsx";
import { ThinkingSlider } from "./ThinkingSlider";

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
    const { t } = useT();

    function handleOpenChange(next: boolean) {
        if (next) props.onOpen?.();
        else setQuery("");
        setOpen(next);
    }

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
    const groups = new Map<string, ModelOption[]>();
    for (const opt of filtered) {
        const list = groups.get(opt.provider);
        if (list) list.push(opt);
        else groups.set(opt.provider, [opt]);
    }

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
                    >
                        <div className="model-menu-search">
                            <TextInput
                                type="text"
                                value={query}
                                placeholder={t("modelMenu.search")}
                                autoFocus
                                onChange={(e) => setQuery(e.target.value)}
                            />
                        </div>
                        <div className="model-menu-scroll">
                            {canClear && (
                                <>
                                    <div className="model-menu-section">
                                        <button
                                            type="button"
                                            role="menuitemradio"
                                            aria-checked={props.value === undefined}
                                            className="ui-menu-item"
                                            onClick={() => {
                                                props.onClear?.();
                                                handleOpenChange(false);
                                            }}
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
                                            const selected =
                                                props.value !== undefined &&
                                                opt.provider === props.value.provider &&
                                                opt.id === props.value.id;
                                            return (
                                                <button
                                                    key={`${opt.provider}|${opt.id}`}
                                                    type="button"
                                                    role="menuitemradio"
                                                    aria-checked={selected}
                                                    className="ui-menu-item"
                                                    onClick={() => {
                                                        props.onModelChange({
                                                            provider: opt.provider,
                                                            id: opt.id,
                                                        });
                                                        handleOpenChange(false);
                                                    }}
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
