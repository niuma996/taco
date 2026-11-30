import {
    type ArtifactInspectResult,
    type ArtifactSummary,
    asSessionId,
    asWorkspaceId,
    ErrorCodes,
} from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { File, Folder } from "lucide-react";
import { useContext, useEffect, useMemo, useState } from "react";
import { ArtifactViewContext } from "../../hooks/useArtifactViewContext";
import { useT } from "../../i18n/useI18n";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { DefaultToolBody } from "./defaults";
import { type ToolViewProps, toolViews } from "./registry";

function summary(details: unknown): ArtifactSummary | undefined {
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

const RASTER = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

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
    if (RASTER.has(artifact.mimeType) && artifact.size <= 1024 * 1024) return true;
    return (
        (artifact.mimeType.startsWith("text/") || artifact.mimeType === "application/json") &&
        artifact.size <= 256 * 1024
    );
}

type ArtifactDetailsState = { view: ArtifactInspectResult } | { expired: boolean };

function ArtifactCard({ artifact }: { artifact: ArtifactSummary }) {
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
    const methods = client?.getServerCapabilities()?.methods;
    const canInspect = Boolean(
        client && request && (!methods || methods.includes("artifact.inspect")),
    );
    const canRead = Boolean(
        client &&
            request &&
            artifact.kind === "file" &&
            (!methods || methods.includes("artifact.read")),
    );
    const inline =
        artifact.kind === "file" && artifact.size <= 1024 * 1024 && RASTER.has(artifact.mimeType);
    const previewable = isPreviewableFile(artifact);
    const [open, setOpen] = useState(false);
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
        view?.preview?.kind === "image" && RASTER.has(view.artifact.mimeType)
            ? `data:${view.artifact.mimeType};base64,${view.preview.data}`
            : undefined;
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
    const tone = view?.delivery ? deliveryTone[view.delivery] : "neutral";
    return (
        <div className="artifact-card">
            <div className="tool-card-read">
                <Icon size={14} aria-hidden="true" />
                <span className="artifact-name" title={label}>
                    {label}
                </span>
                <span className="tool-card-read-status">{metaLabel}</span>
                <div className="artifact-card-actions">
                    {artifact.kind === "directory" ? (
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
                            <Button size="sm" onClick={() => setOpen(true)}>
                                {t("artifact.preview")}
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
            {image && (
                <img className="artifact-inline-image" src={image} alt={label} loading="lazy" />
            )}
            {open && (
                <Modal
                    open={open}
                    onClose={() => setOpen(false)}
                    className="artifact-modal"
                    title={
                        <span className="artifact-modal-title">
                            <Icon size={16} aria-hidden="true" />
                            <span>{label}</span>
                        </span>
                    }
                    description={artifact.title ? artifact.name : undefined}
                    actions={
                        <>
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
                            <span className="artifact-meta-info">
                                {artifact.kind === "directory"
                                    ? metaLabel
                                    : `${metaLabel} · ${artifact.mimeType}`}
                            </span>
                        </div>
                    )}
                    {view?.entries &&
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
                    {view?.preview?.kind === "text" && (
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
    const artifact = tool.status === "ok" ? summary(tool.details) : undefined;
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

toolViews.publish_artifact = {
    summary: (tool) => summary(tool.details)?.title ?? null,
    body: ArtifactToolView,
};
