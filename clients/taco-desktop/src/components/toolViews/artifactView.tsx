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
    const inline =
        artifact.kind === "file" && artifact.size <= 1024 * 1024 && RASTER.has(artifact.mimeType);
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
    return (
        <div className="artifact-card">
            <div className="tool-card-read">
                <Icon size={14} aria-hidden="true" />
                <span className="artifact-name" title={label}>
                    {label}
                </span>
                <span className="tool-card-read-status">
                    {artifact.kind === "directory"
                        ? t("artifact.entries", { count: artifact.entryCount })
                        : t("artifact.bytes", {
                              size: new Intl.NumberFormat().format(artifact.size),
                          })}
                </span>
                {canInspect && (
                    <Button size="sm" onClick={() => setOpen(true)}>
                        {t("artifact.open")}
                    </Button>
                )}
            </div>
            {image && (
                <img className="artifact-inline-image" src={image} alt={label} loading="lazy" />
            )}
            {open && (
                <Modal
                    open={open}
                    onClose={() => setOpen(false)}
                    title={label}
                    description={artifact.title ? artifact.name : undefined}
                    actions={
                        view?.artifact.kind === "file" &&
                        (!methods || methods.includes("artifact.read")) ? (
                            <Button size="sm" disabled={saving} onClick={() => void download()}>
                                {t(saving ? "artifact.saving" : "artifact.save")}
                            </Button>
                        ) : undefined
                    }
                >
                    {!state && <p role="status">{t("artifact.loading")}</p>}
                    {state && "expired" in state && (
                        <p role="status">
                            {t(state.expired ? "artifact.expired" : "artifact.loadFailed")}
                        </p>
                    )}
                    {view && (
                        <p role="status">
                            {t(view.delivery ? deliveryKey[view.delivery] : "artifact.localOnly")}
                        </p>
                    )}
                    {view?.entries &&
                        (view.entries.length ? (
                            <ul className="artifact-entries">
                                {view.entries.map((entry) => (
                                    <li key={entry}>{entry}</li>
                                ))}
                            </ul>
                        ) : (
                            <p>{t("artifact.empty")}</p>
                        ))}
                    {image && <img className="artifact-preview-image" src={image} alt={label} />}
                    {view?.preview?.kind === "text" && (
                        <pre className="tool-card-result">{view.preview.data}</pre>
                    )}
                    {view?.artifact.kind === "file" && !view.preview && (
                        <p>{t("artifact.noPreview")}</p>
                    )}
                    {saveFailed && <p role="alert">{t("artifact.saveFailed")}</p>}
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
