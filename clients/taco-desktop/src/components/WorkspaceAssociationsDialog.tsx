/**
 * WorkspaceAssociationsDialog — edit the directories a workspace may reach
 * beyond its own root.
 *
 * An association widens the workspace's COMMAND SCOPE: the agent may `cd`
 * into an associated directory and run commands there. Beyond that, each
 * directory can be granted the `agents` or `skills` layer, which makes its
 * definitions part of this workspace's configuration. The grants are per
 * directory and off by default — an association is a permission grant, not a
 * merge of another workspace's configuration, and the dialog says so because
 * "associated" invites the wrong reading.
 *
 * GRANULARITY. An IM conversation can be associated on its own, at its peer
 * directory, or across the whole channel. The most specific set wins:
 * conversation, then peer, then channel. Emptying the current level exposes
 * the inherited set below it.
 *
 * The list is edited as a whole: the user adds or removes rows, then saves
 * the full list. The store replaces rather than merges, so a partial update
 * would need a read-modify-write whose result could be stale by the time it
 * lands.
 */

import type {
    WorkspaceAssociationEntry,
    WorkspaceAssociationKey,
    WorkspaceAssociationScope,
} from "@taco-ai/protocol";
import { buildWorkspaceNameMap, makeImPeerAssociationId, parseImCwd } from "@taco-ai/protocol";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, FolderPlus, Trash } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useWorkspaceAssociations } from "../hooks/useWorkspaceAssociations";
import { useT } from "../i18n/useI18n";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { lastSegment } from "../lib/workspaceStorage";
import { Button } from "./ui/Button";
import { EmptyState } from "./ui/EmptyState";
import { FormField } from "./ui/FormField";
import { IconButton } from "./ui/IconButton";
import { Modal } from "./ui/Modal";
import { Select } from "./ui/Select";
import { Switch } from "./ui/Switch";
import { TextInput } from "./ui/TextInput";

/** Which configuration layer a directory contributes. */
type Grant = "agents" | "skills";

export interface WorkspaceAssociationsDialogProps {
    open: boolean;
    onClose: () => void;
    client: TacoClient;
    /** The workspace whose associations are being edited — a directory path
     *  or an `im://` conversation URL. */
    workspace: string;
    /** Open local workspace paths used to compute a minimal unique suffix for the title. */
    workspaceCwds?: readonly string[];
    /**
     * Open the skills or agents pane on one associated directory.
     *
     * The pane needs to know which directory the definition belongs to, so
     * the callback carries it alongside the view.
     */
    onOpenConfiguration?: (target: { view: "skills" | "agents"; dir: string }) => void;
}

export function WorkspaceAssociationsDialog({
    open,
    onClose,
    client,
    workspace,
    workspaceCwds,
    onOpenConfiguration,
}: WorkspaceAssociationsDialogProps) {
    const { t } = useT();
    // The list being edited. Seeded from the store on open, then owned by
    // the dialog until the user saves.
    const [draft, setDraft] = useState<WorkspaceAssociationEntry[]>([]);
    const [adding, setAdding] = useState(false);
    const [newRoot, setNewRoot] = useState("");
    // Which level the edit applies to. An IM conversation offers both; a
    // directory has only one.
    const [scope, setScope] = useState<WorkspaceAssociationScope>("workspace");

    // Memoized on the string: parseImCwd returns a fresh object each call, and
    // `key` below feeds the query key.
    const imRoute = useMemo(() => (workspace ? parseImCwd(workspace) : undefined), [workspace]);
    const canChooseScope = imRoute !== undefined;
    const channelId = imRoute?.channelId;
    const peerId = imRoute?.peerId;

    const key: WorkspaceAssociationKey = useMemo(
        () =>
            scope === "channel" && channelId
                ? { scope: "channel", id: channelId }
                : scope === "peer" && channelId && peerId
                  ? {
                        scope: "peer",
                        id: makeImPeerAssociationId(channelId, peerId),
                    }
                  : { scope: "workspace", id: workspace },
        [scope, channelId, peerId, workspace],
    );

    const { entries, loading, saving, error, save } = useWorkspaceAssociations(
        client,
        open ? key : null,
        open,
    );

    useEffect(() => {
        if (open) setScope("workspace");
    }, [open]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: reset inline add form whenever the edited key changes.
    useEffect(() => {
        if (!open) return;
        setAdding(false);
        setNewRoot("");
    }, [open, key]);

    useEffect(() => {
        if (!open) return;
        setDraft(entries ?? []);
    }, [open, entries]);

    const addRoot = useCallback(() => {
        const value = newRoot.trim();
        if (value.length === 0) return;
        if (!draft.some((e) => e.path === value)) setDraft([...draft, { path: value }]);
        setNewRoot("");
        setAdding(false);
    }, [draft, newRoot]);

    const browseRoot = useCallback(async () => {
        const selected = await openDialog({ directory: true });
        if (selected && !Array.isArray(selected)) {
            if (!draft.some((e) => e.path === selected)) setDraft([...draft, { path: selected }]);
            setNewRoot("");
            setAdding(false);
        }
    }, [draft]);

    const removeRoot = useCallback(
        (root: string) => {
            setDraft(draft.filter((e) => e.path !== root));
        },
        [draft],
    );

    const toggleGrant = useCallback(
        (root: string, grant: Grant) => {
            setDraft(
                draft.map((e) =>
                    e.path === root
                        ? {
                              path: e.path,
                              grants: { ...e.grants, [grant]: e.grants?.[grant] !== true },
                          }
                        : e,
                ),
            );
        },
        [draft],
    );

    const handleSave = useCallback(async () => {
        const ok = await save(key, draft);
        if (ok) onClose();
    }, [draft, key, onClose, save]);

    const workspaceLabel = useMemo(() => {
        if (imRoute) return imRoute.peerId;
        if (!workspace) return "";
        const localCwds = (workspaceCwds ?? []).filter((cwd) => !parseImCwd(cwd));
        const nameMap = buildWorkspaceNameMap([...localCwds, workspace]);
        return nameMap.get(workspace) ?? lastSegment(workspace);
    }, [imRoute, workspace, workspaceCwds]);

    return (
        <Modal
            open={open}
            onClose={onClose}
            layer="nested"
            dismissible={!saving}
            title={t("associations.title", { workspace: workspaceLabel })}
            description={t("associations.description")}
            className="workspace-associations-modal"
            actions={
                <>
                    <Button variant="ghost" onClick={onClose} disabled={saving}>
                        {t("associations.cancel")}
                    </Button>
                    <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
                        {saving ? t("app.saving") : t("associations.save")}
                    </Button>
                </>
            }
        >
            {error && (
                <div className="ui-form-error" role="alert">
                    {error}
                </div>
            )}
            {canChooseScope && (
                <FormField
                    className="workspace-associations-scope"
                    label={t("associations.scopeLabel")}
                >
                    <Select
                        value={scope}
                        onValueChange={(v) => setScope(v as WorkspaceAssociationScope)}
                        label={t("associations.scopeLabel")}
                        options={[
                            { value: "workspace", label: t("associations.scopeConversation") },
                            ...(peerId
                                ? [{ value: "peer", label: t("associations.scopePeer") }]
                                : []),
                            { value: "channel", label: t("associations.scopeChannel") },
                        ]}
                    />
                </FormField>
            )}
            {loading ? (
                <EmptyState description={t("associations.loading")} />
            ) : (
                <div className="workspace-associations-list">
                    {draft.length === 0 && !adding && (
                        <EmptyState description={t("associations.empty")} />
                    )}
                    {draft.map((entry) => (
                        <div
                            key={entry.path}
                            className="workspace-associations-row workspace-associations-entry"
                        >
                            <div className="workspace-associations-entry-main">
                                <span className="workspace-associations-path" title={entry.path}>
                                    {entry.path}
                                </span>
                                <IconButton
                                    size="sm"
                                    variant="ghost"
                                    tone="danger"
                                    aria-label={t("associations.remove")}
                                    onClick={() => removeRoot(entry.path)}
                                >
                                    <Trash size={12} aria-hidden="true" />
                                </IconButton>
                            </div>
                            <div className="workspace-associations-grants">
                                <span className="workspace-associations-grant">
                                    <Switch
                                        checked={entry.grants?.agents === true}
                                        onChange={() => toggleGrant(entry.path, "agents")}
                                        label={t("associations.grantAgents")}
                                    />
                                    <span>{t("associations.grantAgents")}</span>
                                </span>
                                <span className="workspace-associations-grant">
                                    <Switch
                                        checked={entry.grants?.skills === true}
                                        onChange={() => toggleGrant(entry.path, "skills")}
                                        label={t("associations.grantSkills")}
                                    />
                                    <span>{t("associations.grantSkills")}</span>
                                </span>
                                {entry.grants?.skills === true && onOpenConfiguration && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() =>
                                            onOpenConfiguration({ view: "skills", dir: entry.path })
                                        }
                                    >
                                        {t("associations.openSkills")}
                                    </Button>
                                )}
                                {entry.grants?.agents === true && onOpenConfiguration && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() =>
                                            onOpenConfiguration({ view: "agents", dir: entry.path })
                                        }
                                    >
                                        {t("associations.openAgents")}
                                    </Button>
                                )}
                            </div>
                        </div>
                    ))}
                    {adding && (
                        <div className="workspace-associations-row workspace-associations-add-row">
                            <TextInput
                                value={newRoot}
                                autoFocus
                                placeholder={t("associations.pathPlaceholder")}
                                aria-label={t("associations.pathPlaceholder")}
                                onChange={(e) => setNewRoot(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                        e.preventDefault();
                                        addRoot();
                                    } else if (e.key === "Escape") {
                                        e.preventDefault();
                                        setAdding(false);
                                        setNewRoot("");
                                    }
                                }}
                            />
                            <IconButton
                                variant="outline"
                                aria-label={t("associations.browse")}
                                title={t("associations.browse")}
                                onClick={() => void browseRoot()}
                            >
                                <FolderOpen size={14} aria-hidden="true" />
                            </IconButton>
                            <Button variant="default" onClick={addRoot}>
                                {t("associations.add")}
                            </Button>
                        </div>
                    )}
                    {!adding && (
                        <Button
                            variant="ghost"
                            className="workspace-associations-add"
                            onClick={() => setAdding(true)}
                        >
                            <FolderPlus size={14} aria-hidden="true" />
                            {t("associations.addDirectory")}
                        </Button>
                    )}
                </div>
            )}
        </Modal>
    );
}
