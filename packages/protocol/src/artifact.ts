export interface ArtifactSummary {
    version: 1;
    id: string;
    kind: "file" | "directory";
    name: string;
    title?: string;
    mimeType: string;
    size: number;
    entryCount: number;
}

export type ArtifactDeliveryStatus = "pending" | "sending" | "confirmed" | "failed" | "unknown";

export interface ArtifactInspectResult {
    artifact: ArtifactSummary;
    delivery?: ArtifactDeliveryStatus;
    entries?: string[];
    preview?: { kind: "image" | "text"; data: string };
}

export interface ArtifactReadResult {
    /** Base64-encoded bounded chunk; null marks EOF. */
    data: string | null;
}
