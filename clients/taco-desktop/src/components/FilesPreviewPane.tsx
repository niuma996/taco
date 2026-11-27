/**
 * FilesPreviewPane — file preview popup body.
 *
 * Render rules:
 *  - loading → "…"
 *  - blocked → hint and actions to open in the default app or reveal in folder
 *  - forbidden → grant-access prompt (path outside the FS scope)
 *  - error → error message
 *  - markdown → rendered view (AssistantMarkdown) with a rendered/source toggle
 *  - html → sandboxed iframe loaded via `convertFileSrc(absPath)` so relative
 *    resources resolve against the file's own directory; sandbox=allow-scripts
 *    to keep parity with browser rendering. Falls back to "Open in browser"
 *    for files that need full browser privileges
 *  - code → shiki-highlighted, one innerHTML render (never per-line nodes)
 *  - plain text → unhighlighted <pre>
 *
 * The parent keys this component by selectedRelPath so the markdown view
 * toggle resets on file switch.
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useState } from "react";
import { errorText, type PreviewBlock } from "../hooks/useFilePreview";
import { useT } from "../i18n/useI18n";
import { getExtension, imageMimeFor, shikiLangFor } from "../lib/fileTypes";
import { fileUrl } from "../lib/fileUrl";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { HighlightedCode } from "./HighlightedCode";
import { Button } from "./ui/Button";

export interface FilesPreviewPaneProps {
    selectedRelPath: string;
    content: string | null;
    block: PreviewBlock | null;
    error: string | null;
    loading: boolean;
    /** Absolute path for opening or revealing the file outside the preview. */
    absPath: string;
    /** Read failed because the path is outside the FS scope. */
    forbidden: boolean;
    /** Grant access to absPath, then re-read. */
    onGrantAccess: () => void;
}

export function FilesPreviewPane(props: FilesPreviewPaneProps) {
    const { t } = useT();
    const { selectedRelPath, content, block, error, loading, absPath } = props;
    const { forbidden, onGrantAccess } = props;
    const isMarkdown = shikiLangFor(selectedRelPath) === "markdown";
    const isHtml = shikiLangFor(selectedRelPath) === "html";
    const isImage = imageMimeFor(selectedRelPath) !== null;
    const [mdView, setMdView] = useState<"rendered" | "source">(isHtml ? "source" : "rendered");
    const [openError, setOpenError] = useState<string | null>(null);

    function openExternally() {
        setOpenError(null);
        void openUrl(fileUrl(absPath)).catch((err: unknown) => {
            console.error("[taco] open file failed", err);
            setOpenError(errorText(err));
        });
    }

    return (
        <div className="files-preview-pane">
            <div className="files-preview-toolbar">
                <span className="files-preview-path" title={selectedRelPath}>
                    {selectedRelPath}
                </span>
                {(isMarkdown || isHtml) && content !== null && (
                    <div className="files-preview-view-toggle">
                        <button
                            type="button"
                            data-active={mdView === "rendered"}
                            onClick={() => setMdView("rendered")}
                        >
                            {t("files.viewRendered")}
                        </button>
                        <button
                            type="button"
                            data-active={mdView === "source"}
                            onClick={() => setMdView("source")}
                        >
                            {t("files.viewSource")}
                        </button>
                        {isHtml && (
                            <button
                                type="button"
                                className="files-preview-action"
                                onClick={openExternally}
                            >
                                {t("files.viewBrowser")}
                            </button>
                        )}
                    </div>
                )}
            </div>
            <div className="files-preview-scroll">
                {openError !== null && (
                    <div className="files-preview-error" role="alert">
                        {t("files.openFailed", { error: openError })}
                    </div>
                )}
                {loading && <div className="files-preview-empty">…</div>}
                {!loading && block !== null && (
                    <BlockedPreview
                        block={block}
                        fileName={selectedRelPath}
                        absPath={absPath}
                        onOpen={openExternally}
                    />
                )}
                {!loading && block === null && error && forbidden && (
                    <ForbiddenPreview absPath={absPath} onGrantAccess={onGrantAccess} />
                )}
                {!loading && block === null && error && !forbidden && (
                    <div className="files-preview-error" role="alert">
                        {t("files.previewError")}: {error}
                    </div>
                )}
                {!loading &&
                    block === null &&
                    !error &&
                    content !== null &&
                    (isImage ? (
                        <img className="files-preview-image" src={content} alt={selectedRelPath} />
                    ) : isMarkdown && mdView === "rendered" ? (
                        <AssistantMarkdown
                            text={content}
                            className="md-assistant files-preview-md"
                        />
                    ) : isHtml && mdView === "rendered" ? (
                        <iframe
                            src={convertFileSrc(absPath)}
                            sandbox="allow-scripts"
                            className="files-preview-html-frame"
                            title={selectedRelPath}
                        />
                    ) : (
                        <PreviewCode code={content} fileName={selectedRelPath} />
                    ))}
            </div>
        </div>
    );
}

/**
 * Out-of-scope file: offer a one-file grant instead of the raw
 * "forbidden path" error. The click is the authorization, so this only
 * renders on an explicit user action path.
 */
function ForbiddenPreview({
    absPath,
    onGrantAccess,
}: {
    absPath: string;
    onGrantAccess: () => void;
}) {
    const { t } = useT();
    return (
        <div className="files-preview-blocked">
            <div className="files-preview-blocked-message">{t("files.forbiddenTitle")}</div>
            <div className="files-preview-blocked-hint">{t("files.forbiddenHint")}</div>
            <div className="files-preview-blocked-actions">
                <Button size="sm" onClick={onGrantAccess}>
                    {t("files.grantAccess")}
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                        void revealItemInDir(absPath).catch((err: unknown) => {
                            console.error("[taco] reveal file failed", err);
                        });
                    }}
                >
                    {t("files.revealInFolder")}
                </Button>
            </div>
        </div>
    );
}

/** Offer system actions for files that can't be previewed. */
function BlockedPreview({
    block,
    fileName,
    absPath,
    onOpen,
}: {
    block: PreviewBlock;
    fileName: string;
    absPath: string;
    onOpen: () => void;
}) {
    const { t } = useT();
    const ext = getExtension(fileName);
    const message =
        block === "binary" && ext === "pdf"
            ? t("files.pdfPreviewUnavailable")
            : block === "binary"
              ? t("files.binaryFile", { ext: ext || "bin" })
              : block === "tooLarge"
                ? t("files.tooLarge")
                : t("files.unsupported");
    return (
        <div className="files-preview-blocked">
            <div className="files-preview-blocked-message">{message}</div>
            <div className="files-preview-blocked-actions">
                <Button size="sm" onClick={onOpen}>
                    {t("files.openInDefaultApp")}
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                        void revealItemInDir(absPath).catch((err: unknown) => {
                            console.error("[taco] reveal file failed", err);
                        });
                    }}
                >
                    {t("files.revealInFolder")}
                </Button>
            </div>
        </div>
    );
}

/**
 * Code body: shiki-highlighted HTML in one shot, or a plain <pre> for
 * text / as a fallback when the language grammar fails to load.
 *
 * The two class names differ by branch, so this stays a thin wrapper rather
 * than passing one className into HighlightedCode.
 */
function PreviewCode({ code, fileName }: { code: string; fileName: string }) {
    const lang = shikiLangFor(fileName);
    if (lang === "text") return <pre className="files-preview-plain">{code}</pre>;
    return <HighlightedCode code={code} lang={lang} className="files-preview-code" />;
}
