/**
 * WorkspaceMode — which conversation list the sidebar shows.
 *
 * "workspace" is the filesystem workspaces and their sessions; "im" is the
 * IM channel conversations. The type lives here rather than next to the
 * switch component so that config storage can name a startup preference
 * without importing from the component layer.
 */
export type WorkspaceMode = "workspace" | "im";
