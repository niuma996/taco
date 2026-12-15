/**
 * AddAgentMenu — the agents pane's "+" button. Opens a menu of the agent
 * kinds; picking one opens that kind's form. The kind is chosen here rather
 * than inside the form because the runtimes share almost no settings.
 */
import type { AgentRuntime } from "@taco-ai/protocol";
import { Plus } from "lucide-react";
import { useT } from "../../i18n/useI18n.ts";
import { DropdownMenu, DropdownMenuItem, DropdownMenuSeparator } from "../ui/DropdownMenu.tsx";
import { IconButton } from "../ui/IconButton.tsx";

const KINDS: ReadonlyArray<{ runtime: AgentRuntime; labelKey: string; hintKey: string }> = [
    { runtime: "standard", labelKey: "agents.addStandard", hintKey: "agents.addStandardHint" },
    { runtime: "claude-code", labelKey: "agents.addCc", hintKey: "agents.addCcHint" },
    { runtime: "codex", labelKey: "agents.addCodex", hintKey: "agents.addCodexHint" },
    { runtime: "acp", labelKey: "agents.addAcp", hintKey: "agents.addAcpHint" },
];

export function AddAgentMenu({
    onPick,
    allowAcp = true,
    onGoToGlobalConfig,
}: {
    onPick: (runtime: AgentRuntime) => void;
    allowAcp?: boolean;
    onGoToGlobalConfig?: () => void;
}) {
    const { t } = useT();
    return (
        <DropdownMenu
            // The pane header sits at the top edge, so the menu opens downward
            // (Radix flips it if that ever runs out of room).
            side="bottom"
            align="start"
            sideOffset={4}
            className="agent-add-menu"
            trigger={
                <IconButton title={t("agents.new")} aria-label={t("agents.new")}>
                    <Plus size={14} aria-hidden="true" />
                </IconButton>
            }
        >
            {KINDS.map((k) => {
                // ACP definitions name an arbitrary command, so the backend only
                // accepts them in the user's global scope. Keep the kind visible
                // and explain the restriction instead of silently dropping it.
                const disabled = k.runtime === "acp" && !allowAcp;
                return (
                    <DropdownMenuItem
                        key={k.runtime}
                        className="agent-add-item"
                        disabled={disabled}
                        onSelect={() => onPick(k.runtime)}
                    >
                        <span className="agent-add-item-label">{t(k.labelKey)}</span>
                        <span className="agent-add-item-hint">
                            {disabled ? t("agents.acpGlobalOnly") : t(k.hintKey)}
                        </span>
                    </DropdownMenuItem>
                );
            })}
            {!allowAcp && onGoToGlobalConfig && (
                <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={onGoToGlobalConfig}>
                        {t("agents.goToGlobalConfig")}
                    </DropdownMenuItem>
                </>
            )}
        </DropdownMenu>
    );
}
