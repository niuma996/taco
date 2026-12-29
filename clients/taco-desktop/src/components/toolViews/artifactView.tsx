import {
    type ArtifactInspectResult,
    type ArtifactSummary,
    asSessionId,
    asWorkspaceId,
    ErrorCodes,
} from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import { convertFileSrc } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { openUrl } from "@tauri-apps/plugin-opener";
import { File, Folder } from "lucide-react";
import { useContext, useEffect, useMemo, useState } from "react";
import { ArtifactViewContext } from "../../hooks/useArtifactViewContext";
import { useT } from "../../i18n/useI18n";
import { fileUrl } from "../../lib/fileUrl";
import { AssistantMarkdown } from "../AssistantMarkdown";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { DefaultToolBody } from "./defaults";
import { type ToolViewProps, toolViews } from "./registry";

export function extractArtifactSummary(details: unknown): ArtifactSummary | undefined {
    const a = (details as { artifact?: Partial<ArtifactSummary> } | undefined)?.artifact;
    if (
        a?.version === 1 &&
        typeof a.id === "string" &&
        /^[a-f0-9]{64}$/.test(a.id) &&
        (a.kind === "directory" || a.kind === "file") &&
        typeof a.name === "string" &&
        typeof a.mimeType === "string" &&
        typeof a.size === "number" &&
        typeof a.entryCount === "number"
    )
        return a as ArtifactSummary;
    return undefined;
}

const IMAGE_MIMES = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
    "image/svg+xml",
]);

const deliveryKey = {
    pending: "artifact.pending",
    sending: "artifact.pending",
    confirmed: "artifact.sent",
    failed: "artifact.failed",
    unknown: "artifact.unknown",
} as const;

const deliveryTone = {
    pending: "pending",
    sending: "pending",
    confirmed: "ok",
    failed: "bad",
    unknown: "pending",
} as const;

type InlineDisplayKind = "image" | "html" | "htmlDir" | "markdown" | "csv" | null;

function artifactProtocolUrl(previewRoute: string): string {
    const clean = previewRoute.replace(/^\/+/, "");
    const isWindows = typeof navigator !== "undefined" && /\bWindows\b/i.test(navigator.userAgent);
    const origin = isWindows ? "http://taco-artifact.localhost" : "taco-artifact://localhost";
    return `${origin}/${clean}`;
}

/**
 * Fallback derivation for an older running daemon that returns `localEntryPath`
 * without `previewRoute`: extract `<scope>/<id>/<entry>` from the snapshot path.
 */
function previewRouteFromLocalPath(localEntryPath: string | undefined): string | undefined {
    if (!localEntryPath) return undefined;
    const normalized = localEntryPath.replace(/\\/g, "/");
    const match = normalized.match(/\/artifacts\/([a-f0-9]{64})\/([a-f0-9]{64})\/content\/(.+)$/);
    if (!match) return undefined;
    return `${match[1]}/${match[2]}/${match[3]}`;
}

function inlineDisplayKind(artifact: ArtifactSummary): InlineDisplayKind {
    if (artifact.kind === "directory") {
        return typeof artifact.htmlEntry === "string" && artifact.htmlEntry.length > 0
            ? "htmlDir"
            : null;
    }
    if (IMAGE_MIMES.has(artifact.mimeType) && artifact.size <= 1024 * 1024) return "image";
    if (artifact.mimeType === "text/html" && artifact.size <= 1024 * 1024) return "html";
    if (artifact.mimeType === "text/markdown" && artifact.size <= 512 * 1024) return "markdown";
    if (artifact.mimeType === "text/csv" && artifact.size <= 256 * 1024) return "csv";
    return null;
}

function formatArtifactSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) {
        const kb = bytes / 1024;
        return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isPreviewableFile(artifact: ArtifactSummary): boolean {
    if (artifact.kind !== "file") return false;
    if (IMAGE_MIMES.has(artifact.mimeType) && artifact.size <= 1024 * 1024) return true;
    if (artifact.mimeType === "text/html" && artifact.size <= 1024 * 1024) return true;
    if (artifact.mimeType === "text/markdown" && artifact.size <= 512 * 1024) return true;
    return (
        (artifact.mimeType.startsWith("text/") || artifact.mimeType === "application/json") &&
        artifact.size <= 256 * 1024
    );
}

/** Lightweight RFC 4180 CSV parser for bounded inline/modal table preview. */
function parseCsvRows(raw: string, maxRows = 200): { rows: string[][]; truncated: boolean } {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let inQuotes = false;
    let truncated = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (inQuotes) {
            if (ch === '"') {
                if (raw[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                field += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ",") {
            row.push(field);
            field = "";
        } else if (ch === "\r" || ch === "\n") {
            if (ch === "\r" && raw[i + 1] === "\n") i++;
            row.push(field);
            field = "";
            if (row.some((cell) => cell.length > 0)) {
                rows.push(row);
                if (rows.length >= maxRows) {
                    truncated = i + 1 < raw.length;
                    break;
                }
            }
            row = [];
        } else {
            field += ch;
        }
    }
    if (!truncated && (field.length > 0 || row.length > 0)) {
        row.push(field);
        if (row.some((cell) => cell.length > 0)) rows.push(row);
    }
    return { rows, truncated };
}

function CsvTablePreview({
    data,
    maxDataRows,
    truncatedLabel,
}: {
    data: string;
    maxDataRows: number;
    truncatedLabel?: string;
}) {
    const parsed = useMemo(() => parseCsvRows(data, maxDataRows + 2), [data, maxDataRows]);
    if (parsed.rows.length === 0) return null;
    const [header, ...body] = parsed.rows;
    const shownBody = body.slice(0, maxDataRows);
    const hasMore = parsed.truncated || body.length > maxDataRows;
    return (
        <div className="artifact-csv-wrap">
            <table className="artifact-csv-table">
                <thead>
                    <tr>
                        {header.map((cell, i) => (
                            <th key={i}>{cell}</th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {shownBody.map((cells, r) => (
                        <tr key={r}>
                            {header.map((_, c) => (
                                <td key={c}>{cells[c] ?? ""}</td>
                            ))}
                        </tr>
                    ))}
                </tbody>
            </table>
            {hasMore && truncatedLabel && <p className="artifact-csv-more">{truncatedLabel}</p>}
        </div>
    );
}

type ArtifactDetailsState = { view: ArtifactInspectResult } | { expired: boolean };

export function ArtifactCard({
    artifact,
    defaultCollapsed = false,
}: {
    artifact: ArtifactSummary;
    defaultCollapsed?: boolean;
}) {
    const { t } = useT();
    const target = useContext(ArtifactViewContext);
    const client = target?.client;
    const request = useMemo(
        () =>
            target?.sid
                ? {
                      workspace: asWorkspaceId(target.cwd),
                      sessionId: asSessionId(target.sid),
                      artifactId: artifact.id,
                  }
                : undefined,
        [target?.cwd, target?.sid, artifact.id],
    );
    const canInspect = Boolean(client && request);
    const canRead = Boolean(client && request && artifact.kind === "file");
    const displayKind = inlineDisplayKind(artifact);
    const inline = displayKind !== null;
    const previewable = isPreviewableFile(artifact) || displayKind === "htmlDir";
    const [open, setOpen] = useState(false);
    const [collapsed, setCollapsed] = useState(defaultCollapsed);
    const [modalView, setModalView] = useState<"rendered" | "source">("rendered");
    const [state, setState] = useState<ArtifactDetailsState>();
    const [saving, setSaving] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);

    useEffect(() => {
        if (!client || !request || !canInspect || (!inline && !open)) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const load = async () => {
            try {
                const result = await client.artifactInspect(request);
                if (cancelled) return;
                setState({ view: result });
                if (open && (result.delivery === "pending" || result.delivery === "sending")) {
                    timer = setTimeout(() => {
                        void load();
                    }, 3000);
                }
            } catch (error) {
                if (!cancelled)
                    setState({
                        expired:
                            error instanceof RpcRemoteError && error.code === ErrorCodes.NotFound,
                    });
            }
        };
        void load();
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [client, request, canInspect, inline, open]);

    const view = state && "view" in state ? state.view : undefined;
    const image =
        view?.preview?.kind === "image" && IMAGE_MIMES.has(view.artifact.mimeType)
            ? `data:${view.artifact.mimeType};base64,${view.preview.data}`
            : undefined;
    const resolvedPreviewRoute =
        view?.previewRoute ?? previewRouteFromLocalPath(view?.localEntryPath);
    const htmlUrl =
        (displayKind === "html" || displayKind === "htmlDir") && resolvedPreviewRoute
            ? artifactProtocolUrl(resolvedPreviewRoute)
            : displayKind === "htmlDir" && view?.localEntryPath
              ? convertFileSrc(view.localEntryPath)
              : undefined;
    const htmlDoc =
        displayKind === "html" && !htmlUrl && view?.preview?.kind === "text"
            ? view.preview.data
            : undefined;
    const markdownText =
        displayKind === "markdown" && view?.preview?.kind === "text"
            ? view.preview.data
            : undefined;
    const csvText =
        displayKind === "csv" && view?.preview?.kind === "text" ? view.preview.data : undefined;

    const label = artifact.title || artifact.name;
    const Icon = artifact.kind === "directory" ? Folder : File;
    const metaLabel =
        artifact.kind === "directory"
            ? t("artifact.entries", { count: artifact.entryCount })
            : formatArtifactSize(artifact.size);

    const download = async () => {
        if (!request || !client || artifact.size < 0 || artifact.size > 48 * 1024 * 1024) return;
        setSaving(true);
        setSaveFailed(false);
        try {
            const path = await save({ defaultPath: artifact.name });
            if (!path) return;
            const bytes = new Uint8Array(artifact.size);
            let offset = 0;
            while (offset < bytes.length) {
                const { data } = await client.artifactRead({ ...request, offset });
                if (!data) throw new Error("Artifact ended early");
                const chunk = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
                if (!chunk.length || offset + chunk.length > bytes.length)
                    throw new Error("Invalid artifact chunk");
                bytes.set(chunk, offset);
                offset += chunk.length;
            }
            await writeFile(path, bytes);
        } catch {
            setSaveFailed(true);
        } finally {
            setSaving(false);
        }
    };

    const openInBrowser = () => {
        if (!view?.localEntryPath) return;
        void openUrl(fileUrl(view.localEntryPath)).catch(() => undefined);
    };

    const tone = view?.delivery ? deliveryTone[view.delivery] : "neutral";
    const isRichInline =
        displayKind === "html" ||
        displayKind === "htmlDir" ||
        displayKind === "markdown" ||
        displayKind === "csv";
    const supportsModalToggle =
        displayKind === "html" ||
        displayKind === "htmlDir" ||
        displayKind === "markdown" ||
        displayKind === "csv";
    const wideModal = isRichInline;
    const hasInlinePreview =
        Boolean(image) ||
        (!collapsed &&
            (htmlUrl !== undefined ||
                htmlDoc !== undefined ||
                markdownText !== undefined ||
                csvText !== undefined));

    return (
        <div
            className="artifact-card"
            data-frameless-overlay={hasInlinePreview ? "true" : undefined}
        >
            <div className="tool-card-read">
                <Icon size={14} aria-hidden="true" />
                <span className="artifact-name" title={label}>
                    {label}
                </span>
                <span className="tool-card-read-status">{metaLabel}</span>
                <div className="artifact-card-actions">
                    {isRichInline && canInspect && (
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setCollapsed((prev) => !prev)}
                        >
                            {t(collapsed ? "artifact.showInline" : "artifact.hideInline")}
                        </Button>
                    )}
                    {artifact.kind === "directory" && displayKind !== "htmlDir" ? (
                        target?.onOpenFilesDrawer ? (
                            <>
                                <Button size="sm" onClick={target.onOpenFilesDrawer}>
                                    {t("artifact.openDirectory")}
                                </Button>
                                {canInspect && (
                                    <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
                                        {t("artifact.details")}
                                    </Button>
                                )}
                            </>
                        ) : (
                            canInspect && (
                                <Button size="sm" onClick={() => setOpen(true)}>
                                    {t("artifact.open")}
                                </Button>
                            )
                        )
                    ) : previewable ? (
                        canInspect && (
                            <Button
                                size="sm"
                                onClick={() => {
                                    setModalView("rendered");
                                    setOpen(true);
                                }}
                            >
                                {t(isRichInline ? "artifact.expand" : "artifact.preview")}
                            </Button>
                        )
                    ) : (
                        <>
                            {canRead && (
                                <Button size="sm" disabled={saving} onClick={() => void download()}>
                                    {t(saving ? "artifact.saving" : "artifact.save")}
                                </Button>
                            )}
                            {canInspect && (
                                <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
                                    {t("artifact.details")}
                                </Button>
                            )}
                        </>
                    )}
                </div>
            </div>
            {!open && saveFailed && (
                <p className="artifact-inline-error" role="alert">
                    {t("artifact.saveFailed")}
                </p>
            )}
            {!open && inline && state && "expired" in state && (
                <p className="artifact-inline-state" role="status">
                    {t(state.expired ? "artifact.expired" : "artifact.loadFailed")}
                </p>
            )}
            {image && (
                <button
                    type="button"
                    className="artifact-inline-image-btn"
                    onClick={() => setOpen(true)}
                    aria-label={t("artifact.preview")}
                >
                    <img className="artifact-inline-image" src={image} alt={label} loading="lazy" />
                </button>
            )}
            {!collapsed && htmlUrl !== undefined && (
                <div className="artifact-inline-frame-wrap">
                    <iframe
                        className="artifact-inline-html"
                        src={htmlUrl}
                        sandbox="allow-scripts"
                        title={label}
                    />
                </div>
            )}
            {!collapsed && htmlDoc !== undefined && (
                <div className="artifact-inline-frame-wrap">
                    <iframe
                        className="artifact-inline-html"
                        srcDoc={htmlDoc}
                        sandbox="allow-scripts"
                        title={label}
                    />
                </div>
            )}
            {!collapsed && markdownText !== undefined && (
                <div className="artifact-inline-md-wrap">
                    <AssistantMarkdown
                        text={markdownText}
                        className="md-assistant artifact-inline-md"
                    />
                </div>
            )}
            {!collapsed && csvText !== undefined && (
                <div className="artifact-inline-csv-wrap">
                    <CsvTablePreview
                        data={csvText}
                        maxDataRows={12}
                        truncatedLabel={t("artifact.csvTruncated")}
                    />
                </div>
            )}
            {open && (
                <Modal
                    open={open}
                    onClose={() => setOpen(false)}
                    className={wideModal ? "artifact-modal artifact-modal--wide" : "artifact-modal"}
                    title={
                        <span className="artifact-modal-title">
                            <Icon size={16} aria-hidden="true" />
                            <span>{label}</span>
                        </span>
                    }
                    description={artifact.title ? artifact.name : undefined}
                    actions={
                        <>
                            {view?.localEntryPath && (
                                <Button size="sm" variant="ghost" onClick={openInBrowser}>
                                    {t("artifact.openInBrowser")}
                                </Button>
                            )}
                            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
                                {t("artifact.close")}
                            </Button>
                            {view?.artifact.kind === "file" && canRead && (
                                <Button
                                    size="sm"
                                    variant="primary"
                                    disabled={saving}
                                    onClick={() => void download()}
                                >
                                    {t(saving ? "artifact.saving" : "artifact.save")}
                                </Button>
                            )}
                        </>
                    }
                >
                    {!state && (
                        <div className="artifact-state" role="status">
                            {t("artifact.loading")}
                        </div>
                    )}
                    {state && "expired" in state && (
                        <div className="artifact-state" role="status">
                            {t(state.expired ? "artifact.expired" : "artifact.loadFailed")}
                        </div>
                    )}
                    {view && (
                        <div className="artifact-meta-bar">
                            <span
                                className={`artifact-delivery-badge artifact-delivery-badge--${tone}`}
                                role="status"
                            >
                                <span className="artifact-delivery-dot" aria-hidden="true" />
                                {t(
                                    view.delivery
                                        ? deliveryKey[view.delivery]
                                        : "artifact.localOnly",
                                )}
                            </span>
                            <div className="artifact-meta-right">
                                {supportsModalToggle && (
                                    <div className="artifact-modal-toggle">
                                        <button
                                            type="button"
                                            data-active={modalView === "rendered"}
                                            onClick={() => setModalView("rendered")}
                                        >
                                            {t("artifact.viewRendered")}
                                        </button>
                                        <button
                                            type="button"
                                            data-active={modalView === "source"}
                                            onClick={() => setModalView("source")}
                                        >
                                            {t(
                                                displayKind === "htmlDir"
                                                    ? "artifact.viewFiles"
                                                    : "artifact.viewSource",
                                            )}
                                        </button>
                                    </div>
                                )}
                                <span className="artifact-meta-info">
                                    {artifact.kind === "directory"
                                        ? metaLabel
                                        : `${metaLabel} · ${artifact.mimeType}`}
                                </span>
                            </div>
                        </div>
                    )}
                    {view?.entries &&
                        (displayKind !== "htmlDir" || modalView === "source" || !htmlUrl) &&
                        (view.entries.length ? (
                            <ul className="artifact-entries">
                                {view.entries.map((entry) => {
                                    const isDir = entry.endsWith("/");
                                    const EntryIcon = isDir ? Folder : File;
                                    return (
                                        <li key={entry} className="artifact-entry">
                                            <EntryIcon size={13} aria-hidden="true" />
                                            <span>{entry}</span>
                                        </li>
                                    );
                                })}
                            </ul>
                        ) : (
                            <div className="artifact-state">{t("artifact.empty")}</div>
                        ))}
                    {image && (
                        <div className="artifact-preview-stage">
                            <img className="artifact-preview-image" src={image} alt={label} />
                        </div>
                    )}
                    {htmlUrl !== undefined && modalView === "rendered" && (
                        <iframe
                            className="artifact-modal-html"
                            src={htmlUrl}
                            sandbox="allow-scripts"
                            title={label}
                        />
                    )}
                    {htmlDoc !== undefined && modalView === "rendered" && (
                        <iframe
                            className="artifact-modal-html"
                            srcDoc={htmlDoc}
                            sandbox="allow-scripts"
                            title={label}
                        />
                    )}
                    {markdownText !== undefined && modalView === "rendered" && (
                        <div className="artifact-modal-md">
                            <AssistantMarkdown
                                text={markdownText}
                                className="md-assistant artifact-preview-md"
                            />
                        </div>
                    )}
                    {csvText !== undefined && modalView === "rendered" && (
                        <div className="artifact-modal-csv">
                            <CsvTablePreview
                                data={csvText}
                                maxDataRows={200}
                                truncatedLabel={t("artifact.csvTruncated")}
                            />
                        </div>
                    )}
                    {view?.preview?.kind === "text" &&
                        (!supportsModalToggle || modalView === "source") && (
                            <pre className="artifact-preview-text">{view.preview.data}</pre>
                        )}
                    {view?.artifact.kind === "file" && !view.preview && (
                        <div className="artifact-state">{t("artifact.noPreview")}</div>
                    )}
                    {saveFailed && (
                        <p className="artifact-error" role="alert">
                            {t("artifact.saveFailed")}
                        </p>
                    )}
                </Modal>
            )}
        </div>
    );
}

function ArtifactToolView({ tool }: ToolViewProps) {
    const artifact = tool.status === "ok" ? extractArtifactSummary(tool.details) : undefined;
    const target = useContext(ArtifactViewContext);
    return artifact ? (
        <ArtifactCard
            key={JSON.stringify([target?.cwd, target?.sid, artifact.id])}
            artifact={artifact}
        />
    ) : (
        <DefaultToolBody tool={tool} />
    );
}

toolViews.publishArtifact = {
    presentation: "frameless",
    body: ArtifactToolView,
};
