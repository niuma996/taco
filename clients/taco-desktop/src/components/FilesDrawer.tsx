/**
 * FilesDrawer — inline right-side panel holding useFileTree. A flex sibling
 * inside .layout (same layer as TaskPanel), not a modal overlay: the chat
 * area stays interactive while the panel is open.
 *
 * File preview is a floating popup (Radix Dialog) rather than an inline
 * pane: the tree panel keeps its 280px width, and the preview gets a wide
 * centered window without squeezing the chat column.
 *
 * This file only orchestrates:
 *  - activeCwd change → refresh tree + clear preview
 *  - open change → loadRoot once
 */

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { buildWorkspaceNameMap } from "@taco-ai/protocol";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, ChevronDown, Folder, FolderOpen, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { DragHandleProps } from "../hooks/primitives/useDragResize";
import { useFilePreview } from "../hooks/useFilePreview";
import { useFileTree } from "../hooks/useFileTree";
import { type GitWorkspaceClient, useGitWorkspace } from "../hooks/useGitWorkspace";
import {
    useWorkspaceAssociationEntries,
    type WorkspaceAssociationsGetClient,
} from "../hooks/useWorkspaceAssociations";
import { useT } from "../i18n/useI18n";
import { createFsClient, type FsClient } from "../lib/clients/fsClient";
import { fileUrl } from "../lib/fileUrl";
import { lastSegment } from "../lib/workspaceStorage";
import { FilePreviewPopup } from "./FilePreviewPopup";
import { FilesTreeView, type FilesTreeViewProps } from "./FilesTreeView";
import { RightPanel } from "./panels/RightPanel";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton.tsx";
import { Switch } from "./ui/Switch.tsx";

// Shared between the switch and its visible label so clicking the text
// toggles hidden files, matching the former wrapping <label> behavior.
const showHiddenId = "files-show-hidden-switch";
const EMPTY_ROOTS: readonly string[] = [];

type FilesDrawerClient = GitWorkspaceClient & WorkspaceAssociationsGetClient;

export interface FilesDrawerProps {
    client?: FilesDrawerClient;
    open: boolean;
    activeCwd: string | null;
    onClose: () => void;
    resizeHandleProps?: DragHandleProps;
    resizeLabel?: string;
}

export function FilesDrawer(props: FilesDrawerProps) {
    if (!props.client) return <FilesDrawerBody {...props} />;
    return <ConnectedFilesDrawer {...props} client={props.client} />;
}

function ConnectedFilesDrawer(props: FilesDrawerProps & { client: FilesDrawerClient }) {
    const { activeCwd, open, client } = props;
    const key = useMemo(
        () => (activeCwd ? { scope: "workspace" as const, id: activeCwd } : null),
        [activeCwd],
    );
    const entries = useWorkspaceAssociationEntries(client, key, open);
    const associatedDirs = useMemo(() => {
        const seen = new Set<string>();
        const dirs: string[] = [];
        for (const entry of entries ?? []) {
            if (!entry.path || entry.path === activeCwd || seen.has(entry.path)) continue;
            seen.add(entry.path);
            dirs.push(entry.path);
        }
        return dirs;
    }, [entries, activeCwd]);
    return <FilesDrawerBody {...props} associatedDirs={associatedDirs} />;
}

function FilesDrawerBody(props: FilesDrawerProps & { associatedDirs?: readonly string[] }) {
    const { open, activeCwd, onClose, resizeHandleProps, resizeLabel, associatedDirs } = props;
    const { t } = useT();
    const roots = associatedDirs ?? EMPTY_ROOTS;
    const [selectedRoot, setSelectedRoot] = useState<string | null>(null);
    const [rootError, setRootError] = useState<string | null>(null);
    const selectRootSeqRef = useRef(0);
    const currentRoot =
        selectedRoot && selectedRoot !== activeCwd && roots.includes(selectedRoot)
            ? selectedRoot
            : activeCwd;

    useEffect(() => {
        if (!activeCwd) return;
        selectRootSeqRef.current += 1;
        setSelectedRoot(null);
        setRootError(null);
    }, [activeCwd]);

    useEffect(() => {
        setSelectedRoot((root) => (root && roots.includes(root) ? root : null));
    }, [roots]);

    // Rebuild fsClient whenever currentRoot changes (the closure captures cwd).
    const fsClient: FsClient | null = useMemo(() => {
        if (!currentRoot) return null;
        return createFsClient(currentRoot);
    }, [currentRoot]);

    const tree = useFileTree(
        // Dummy api while cwd is null; the hook only calls it from effects.
        fsClient ?? {
            readDir: async () => [],
            readText: async () => "",
            readBinary: async () => new Uint8Array(),
            sizeOf: async () => 0,
        },
    );
    const preview = useFilePreview(
        fsClient ?? {
            readDir: async () => [],
            readText: async () => "",
            readBinary: async () => new Uint8Array(),
            sizeOf: async () => 0,
        },
    );

    // Drawer open / root switch → refresh tree + clear preview.
    // Merged into one effect to avoid loadRoot + refresh both firing
    // fetchDir("") on root change. Skip I/O when open=false so a closed
    // drawer doesn't trigger reads.
    // biome-ignore lint/correctness/useExhaustiveDependencies: tree/preview objects are rebuilt each render and can't go in deps
    useEffect(() => {
        if (!open || !currentRoot || !fsClient) return;
        void tree.refresh();
        preview.clear();
    }, [open, currentRoot, fsClient]);

    async function selectRoot(path: string) {
        if (path === currentRoot) return;
        const seq = ++selectRootSeqRef.current;
        // Grant first: switching into a root the FS plugin cannot read would only
        // replace the current tree with an unexplained read error.
        if (path !== activeCwd) {
            try {
                await tauriInvoke("set_fs_scope", { path });
            } catch (error) {
                if (seq !== selectRootSeqRef.current) return;
                console.warn("[taco] set_fs_scope failed:", error);
                setRootError(t("files.grantFailed"));
                return;
            }
            if (seq !== selectRootSeqRef.current) return;
        }
        setRootError(null);
        preview.clear();
        setSelectedRoot(path === activeCwd ? null : path);
    }

    const rootNameMap = useMemo(
        () => buildWorkspaceNameMap([activeCwd ?? "", ...roots].filter(Boolean)),
        [activeCwd, roots],
    );
    const currentRootLabel = currentRoot
        ? (rootNameMap.get(currentRoot) ?? lastSegment(currentRoot))
        : "";

    // Early return after hooks: a closed panel renders nothing but keeps
    // tree/preview state alive for the next open.
    if (!open) return null;

    return (
        <>
            <RightPanel
                title={t("files.title")}
                onClose={onClose}
                closeLabel={t("app.dismiss")}
                className="files-drawer right-panel-shell"
                resizeHandleProps={resizeHandleProps}
                resizeLabel={resizeLabel}
                actions={
                    currentRoot && (
                        <>
                            <IconButton
                                onClick={() => {
                                    preview.clear();
                                    void tree.refresh();
                                }}
                                aria-label={t("git.refreshFiles")}
                                title={t("git.refreshFiles")}
                            >
                                <RefreshCw size={14} aria-hidden="true" />
                            </IconButton>
                            <IconButton
                                onClick={() => {
                                    // A file:// URL for a directory lands in the OS
                                    // file manager (Finder/Explorer), so the user
                                    // sees the current root's contents directly.
                                    void openUrl(fileUrl(currentRoot)).catch((err: unknown) => {
                                        console.error("[taco] open workspace failed", err);
                                    });
                                }}
                                aria-label={t("files.revealRoot", {
                                    name: currentRootLabel,
                                })}
                                title={t("files.revealRoot", { name: currentRootLabel })}
                            >
                                <FolderOpen size={14} aria-hidden="true" />
                            </IconButton>
                        </>
                    )
                }
            >
                {!currentRoot ? (
                    // files-drawer-body gives the empty state a flex:1 base so its
                    // height:100% centering resolves against a stable height.
                    <div className="files-drawer-body">
                        <div className="files-preview-empty">{t("files.previewEmpty")}</div>
                    </div>
                ) : (
                    <div className="files-drawer-body">
                        <div className="files-tree-pane">
                            {activeCwd && roots.length > 0 && (
                                <FilesRootSwitcher
                                    workspaceRoot={activeCwd}
                                    currentRoot={currentRoot}
                                    roots={roots}
                                    rootNameMap={rootNameMap}
                                    onSelect={(path) => void selectRoot(path)}
                                />
                            )}
                            {rootError && (
                                <div className="files-preview-error" role="alert">
                                    {rootError}
                                </div>
                            )}
                            {tree.error && (
                                <div className="files-preview-error" role="alert">
                                    {t("files.loadError")}: {tree.error}
                                </div>
                            )}
                            <WorkspaceFilesTree
                                client={props.client}
                                cwd={currentRoot}
                                onClearPreview={preview.clear}
                                showHidden={tree.showHidden}
                                entriesByDir={tree.entriesByDir}
                                expanded={tree.expanded}
                                selectedRelPath={preview.selectedRelPath}
                                onToggleExpand={(rel, skipRead) =>
                                    void tree.toggleExpand(rel, skipRead)
                                }
                                onSelect={(rel) => void preview.select(rel)}
                            />
                            <div className="files-tree-footer">
                                <Switch
                                    checked={tree.showHidden}
                                    onChange={(next) => void tree.setShowHidden(next)}
                                    label={t("files.showHidden")}
                                    id={showHiddenId}
                                />
                                <label htmlFor={showHiddenId}>{t("files.showHidden")}</label>
                            </div>
                        </div>
                    </div>
                )}
            </RightPanel>
            {currentRoot !== null && <FilePreviewPopup preview={preview} cwd={currentRoot} />}
        </>
    );
}

function FilesRootSwitcher(props: {
    workspaceRoot: string;
    currentRoot: string;
    roots: readonly string[];
    rootNameMap: ReadonlyMap<string, string>;
    onSelect: (root: string) => void;
}) {
    const { t } = useT();
    const { workspaceRoot, currentRoot, roots, rootNameMap, onSelect } = props;
    const currentRootLabel = rootNameMap.get(currentRoot) ?? lastSegment(currentRoot);
    return (
        <div className="files-root-switcher">
            <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                    <button
                        type="button"
                        className="files-root-trigger"
                        aria-label={`${t("files.switchRoot")}: ${currentRootLabel}`}
                        title={currentRoot}
                    >
                        <Folder size={14} aria-hidden="true" />
                        <span className="files-root-trigger-name">{currentRootLabel}</span>
                        <ChevronDown size={12} aria-hidden="true" />
                    </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                    <DropdownMenu.Content
                        className="ui-menu files-root-menu"
                        side="bottom"
                        align="start"
                        sideOffset={4}
                        collisionPadding={8}
                    >
                        <DropdownMenu.RadioGroup
                            value={currentRoot}
                            onValueChange={(path) => {
                                if (path !== currentRoot) onSelect(path);
                            }}
                        >
                            <DropdownMenu.Label className="files-root-menu-label">
                                {t("files.workspaceRoot")}
                            </DropdownMenu.Label>
                            <FilesRootMenuItem
                                path={workspaceRoot}
                                label={rootNameMap.get(workspaceRoot) ?? lastSegment(workspaceRoot)}
                                currentRoot={currentRoot}
                            />
                            <DropdownMenu.Separator className="ui-menu-separator" />
                            <DropdownMenu.Label className="files-root-menu-label">
                                {t("files.associatedDirs")}
                            </DropdownMenu.Label>
                            {roots.map((path) => (
                                <FilesRootMenuItem
                                    key={path}
                                    path={path}
                                    label={rootNameMap.get(path) ?? lastSegment(path)}
                                    currentRoot={currentRoot}
                                />
                            ))}
                        </DropdownMenu.RadioGroup>
                    </DropdownMenu.Content>
                </DropdownMenu.Portal>
            </DropdownMenu.Root>
        </div>
    );
}

function FilesRootMenuItem(props: { path: string; label: string; currentRoot: string }) {
    const { path, label, currentRoot } = props;
    return (
        <DropdownMenu.RadioItem className="ui-menu-item files-root-item" value={path}>
            <Folder size={14} aria-hidden="true" />
            <span className="files-root-item-text">
                <span className="files-root-item-name">{label}</span>
                <span className="files-root-item-path" title={path}>
                    {path}
                </span>
            </span>
            {path === currentRoot && <Check size={14} aria-hidden="true" />}
        </DropdownMenu.RadioItem>
    );
}

interface WorkspaceFilesTreeProps extends FilesTreeViewProps {
    onToggleExpand: (rel: string, skipRead?: boolean) => void;
    client?: GitWorkspaceClient;
    cwd: string;
    onClearPreview: () => void;
}

// Keep the no-client tree independent of QueryClientProvider for existing embeds.
function WorkspaceFilesTree(props: WorkspaceFilesTreeProps) {
    if (!props.client) return <FilesTreeView {...props} />;
    return <GitFilesTree {...props} client={props.client} />;
}

function GitFilesTree({
    client,
    cwd,
    onClearPreview,
    ...props
}: WorkspaceFilesTreeProps & { client: GitWorkspaceClient }) {
    const { t } = useT();
    const git = useGitWorkspace(client, cwd, true, true);
    const changes = git.data?.status === "repository" ? git.data.changes : undefined;
    const statsUnavailable =
        git.data?.status === "repository" && git.data.statsUnavailable === true;
    const selectedDeleted = changes?.some(
        (change) => change.path === props.selectedRelPath && change.kind === "deleted",
    );
    useEffect(() => {
        if (selectedDeleted) onClearPreview();
    }, [selectedDeleted, onClearPreview]);
    return (
        <>
            {git.loading && (
                <div className="files-git-status" role="status">
                    {t("git.loading")}
                </div>
            )}
            {git.error && (
                <div className="files-git-status" role="alert">
                    <span>{t("git.inspectFailed", { error: git.error })}</span>
                    <Button
                        size="sm"
                        variant="ghost"
                        disabled={git.refreshing}
                        onClick={() => void git.refresh()}
                    >
                        {t("git.retry")}
                    </Button>
                </div>
            )}
            {statsUnavailable && (
                <div className="files-git-status" role="status">
                    {t("git.statsUnavailable")}
                </div>
            )}
            <FilesTreeView
                {...props}
                gitChanges={changes}
                onToggleExpand={(rel) => {
                    const descendants = changes?.filter((change) =>
                        change.path.startsWith(`${rel}/`),
                    );
                    const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
                    const existsInSnapshot = props.entriesByDir
                        .get(parent)
                        ?.some((entry) => entry.relPath === rel && entry.kind === "dir");
                    const deletedDirectory = Boolean(
                        !existsInSnapshot &&
                            descendants?.length &&
                            descendants.every((change) => change.kind === "deleted"),
                    );
                    props.onToggleExpand(rel, deletedDirectory);
                }}
            />
        </>
    );
}
