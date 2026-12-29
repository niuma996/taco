/**
 * write inline view — file path as one plain line; file content stays in the
 * shared details panel and is serialized only when opened.
 */

import { useT } from "../../i18n/useI18n";
import { shortPath, type UiToolCall } from "../../lib/chat/chatUtils";
import { fallbackInlineText } from "./_util";
import { type ToolViewProps, toolViews } from "./registry";

function writePath(tool: UiToolCall): string {
    const args = (tool.args ?? {}) as { path?: unknown; file_path?: unknown; filePath?: unknown };
    for (const candidate of [args.path, args.file_path, args.filePath]) {
        if (typeof candidate === "string" && candidate.length > 0) return shortPath(candidate);
    }
    return "";
}

function WriteInlineView({ tool }: ToolViewProps) {
    const { t } = useT();
    const path = writePath(tool);
    if (path === "") {
        const fallback = fallbackInlineText(tool);
        return <span title={fallback}>{fallback}</span>;
    }
    const text =
        tool.status === "running"
            ? t("activity.writeRunning", { path })
            : t("activity.writeDone", { path });
    return <span title={text}>{text}</span>;
}

toolViews.write = { presentation: "inline", body: WriteInlineView };
