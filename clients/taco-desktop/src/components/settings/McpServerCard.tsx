/**
 * McpServerCard — one MCP server row in the settings list.
 * Shows id, transport badge, health status, tool count, enabled toggle, edit, delete.
 */

import type { McpServerConfigView, McpServerView } from "@taco-ai/protocol";
import { Pencil, Trash } from "lucide-react";
import { useT } from "../../i18n/useI18n.ts";
import { Badge } from "../ui/Badge.tsx";
import { IconButton } from "../ui/IconButton.tsx";
import { SettingsRow } from "../ui/SettingsSection.tsx";
import { StatusDot, type StatusTone } from "../ui/StatusDot.tsx";
import { Switch } from "../ui/Switch.tsx";

export interface McpServerCardProps {
    /** Masked server summary — never carries command/args/env/headers/url. */
    cfg: McpServerConfigView;
    /** Live health snapshot — undefined means not yet probed. */
    view?: McpServerView;
    /** The MCP-side raw tool names, for display. */
    tools: string[];
    disabled: boolean;
    onToggle: (id: string, enabled: boolean) => void;
    /** Opens edit — the caller fetches the full config via mcp.getConfig. */
    onEdit: (cfg: McpServerConfigView) => void;
    onDelete: (id: string) => void;
}

/** Probe outcome → the shared status tone. */
function statusTone(status: McpServerView["status"] | undefined): StatusTone {
    if (status === "ok") return "ok";
    if (status === "error") return "bad";
    return "muted";
}

export function McpServerCard(props: McpServerCardProps) {
    const { t } = useT();
    const { cfg, view, tools, disabled } = props;

    const status = view?.status;
    const skipped = status === "skipped";
    const errorMsg = status === "error" ? view?.connectError : undefined;
    const isEnabled = cfg.enabled !== false;

    const statusText =
        status === "ok"
            ? t("settings.mcpServerStatusOk", { count: view?.toolCount ?? tools.length })
            : status === "error"
              ? t("settings.mcpServerStatusError")
              : skipped
                ? t("settings.mcpServerStatusSkipped")
                : t("settings.mcpServerStatusUnknown");
    const statusTitle =
        status === "error"
            ? errorMsg
            : skipped
              ? t("settings.mcpServerStatusSkippedHint")
              : undefined;

    return (
        <SettingsRow
            className={`mcp-server-card${isEnabled ? "" : " mcp-server-card--disabled"}`}
            align="start"
            title={
                <span className="mcp-server-card-title">
                    <span className="mcp-server-name">{cfg.id}</span>
                    <Badge tone="neutral" size="xs">
                        {cfg.transport}
                    </Badge>
                    {!isEnabled && (
                        <Badge tone="warn" size="xs" title={t("settings.mcpServerDisabledHint")}>
                            {t("settings.mcpServerDisabled")}
                        </Badge>
                    )}
                </span>
            }
            description={
                <StatusDot tone={statusTone(status)} title={statusTitle}>
                    {statusText}
                </StatusDot>
            }
            control={
                <>
                    <Switch
                        checked={cfg.enabled !== false}
                        disabled={disabled}
                        onChange={(checked) => props.onToggle(cfg.id, checked)}
                        label={t("settings.mcpServerToggleEnabled")}
                    />
                    <IconButton
                        size="lg"
                        variant="outline"
                        disabled={disabled}
                        title={t("settings.mcpServerEditBtn")}
                        aria-label={t("settings.mcpServerEditBtn")}
                        onClick={() => props.onEdit(cfg)}
                    >
                        <Pencil size={14} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                        size="lg"
                        variant="outline"
                        tone="danger"
                        disabled={disabled}
                        title={t("settings.mcpServerDelete")}
                        aria-label={t("settings.mcpServerDelete")}
                        onClick={() => props.onDelete(cfg.id)}
                    >
                        <Trash size={14} aria-hidden="true" />
                    </IconButton>
                </>
            }
        >
            {errorMsg && (
                <p className="mcp-server-error" role="status">
                    {errorMsg}
                </p>
            )}
            {tools.length > 0 && <p className="mcp-server-tools">{tools.join(", ")}</p>}
        </SettingsRow>
    );
}
