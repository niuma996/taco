export interface ArtifactSummary {
    version: 1;
    id: string;
    kind: "file" | "directory";
    name: string;
    title?: string;
    mimeType: string;
    size: number;
    entryCount: number;
    /** Top-level HTML entry file (e.g. `"index.html"`) when a directory is directly renderable. */
    htmlEntry?: string;
}

export type ArtifactDeliveryStatus = "pending" | "sending" | "confirmed" | "failed" | "unknown";

export interface ArtifactInspectResult {
    artifact: ArtifactSummary;
    delivery?: ArtifactDeliveryStatus;
    entries?: string[];
    preview?: { kind: "image" | "text"; data: string };
    /** Local filesystem path to the HTML entry inside a snapshotted directory artifact (local clients only). */
    localEntryPath?: string;
    /**
     * Scheme-relative preview route (`<scope>/<artifactId>/<entry>`) served by
     * desktop's `taco-artifact` protocol so single-file HTML (with inline
     * scripts) and multi-file HTML directories (relative CSS/JS/ES modules)
     * render cleanly inside sandboxed iframes without inheriting parent CSP.
     */
    previewRoute?: string;
}

export interface ArtifactReadResult {
    /** Base64-encoded bounded chunk; null marks EOF. */
    data: string | null;
}
