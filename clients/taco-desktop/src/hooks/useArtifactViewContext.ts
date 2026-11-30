import { createContext } from "react";
import type { TacoClient } from "../lib/clients/tacoClient";

export type ArtifactViewClient = Pick<
    TacoClient,
    "artifactInspect" | "artifactRead" | "getServerCapabilities"
>;
export const ArtifactViewContext = createContext<{
    cwd: string;
    sid?: string;
    client: ArtifactViewClient;
    onOpenFilesDrawer?: () => void;
} | null>(null);
