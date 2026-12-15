/**
 * SkillsPane — skill list panel (shown when mainView = 'skills').
 *
 * Left column: fixed header (title + count + search) above scrollable cards;
 * right column: detail view (name, description, path, markdown content). Pure
 * view — content fetching lives in ConfigurationSkillsController; header/search use PaneHeader.
 */

import type {
    CatalogScope,
    EditableLayerRef,
    LayerRef,
    SkillDiagnosticEntry,
    SkillEntry,
} from "@taco-ai/protocol";
import { Plus } from "lucide-react";
import { useState } from "react";
import { AssistantMarkdown } from "../components/AssistantMarkdown";
import { ConfirmModal } from "../components/ConfirmModal";
import {
    CatalogDetailMetadata,
    ShadowedBadge,
} from "../components/configuration/CatalogDetailMetadata";
import { CatalogLayerBadge } from "../components/configuration/CatalogLayerBadge";
import { PaneHeader } from "../components/PaneHeader";
import { SkillForm, type SkillFormValue } from "../components/skills/SkillForm";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { EmptyState } from "../components/ui/EmptyState";
import { IconButton } from "../components/ui/IconButton";
import { useT } from "../i18n/useI18n";
import { catalogEntryKey, editableLayer, entryLayer } from "../lib/configurationScope";
import { stripFrontmatter } from "../lib/markdownHelpers";

export interface SkillsPaneProps {
    skills: SkillEntry[];
    totalCount: number;
    skillsError: string | null;
    query: string;
    onQueryChange: (q: string) => void;
    diagnostics: SkillDiagnosticEntry[];
    selectedName: string | null;
    selectedSkillKey?: string | null;
    onSelect: (name: string, key?: string) => void;
    content: string;
    /** The selected skill's parsed frontmatter, from `skills.content`. */
    frontmatter: Record<string, unknown>;
    /** The selected skill's body, from `skills.content`. */
    body: string;
    layer?: LayerRef;
    contentEditable?: boolean;
    contentLoading: boolean;
    contentError: string | null;
    /** Direct-layer views fix writes to that layer; aggregate views allow any. */
    editorScope?: CatalogScope;
    /** The associated directories the user granted the skills layer to. */
    associatedDirs?: ReadonlyArray<string>;
    /** Main checkout used as the read-only fallback for a linked worktree. */
    worktreeFallbackPath?: string;
    saving?: boolean;
    onSaveSkill?: (value: SkillFormValue) => Promise<void>;
    onDeleteSkill?: (name: string, layer?: EditableLayerRef) => Promise<void>;
}

export function SkillsPane({
    skills,
    totalCount,
    skillsError,
    query,
    onQueryChange,
    diagnostics,
    selectedName,
    selectedSkillKey,
    onSelect,
    content,
    frontmatter,
    body: contentBody,
    layer,
    contentEditable,
    contentLoading,
    contentError,
    editorScope,
    associatedDirs,
    worktreeFallbackPath,
    saving,
    onSaveSkill,
    onDeleteSkill,
}: SkillsPaneProps) {
    const { t } = useT();
    const selectedSkill = selectedSkillKey
        ? (skills.find((skill) => catalogEntryKey(skill, skill.name) === selectedSkillKey) ??
          skills[0] ??
          null)
        : (skills.find((skill) => skill.name === selectedName) ?? skills[0] ?? null);
    // Editing is driven from the pane; the form's state lives in the
    // component that owns the mutation.
    const [form, setForm] = useState<
        { mode: "new" } | { mode: "edit"; existing: SkillFormValue } | null
    >(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);

    // `duplicate_name` is expected behavior (priority dir wins a same-name
    // collision), not a load failure — keep it out of the warning-styled box.
    const overrideDiagnostics = diagnostics.filter((d) => d.code === "duplicate_name");
    const problemDiagnostics = diagnostics.filter((d) => d.code !== "duplicate_name");

    const listedLocation = editableLayer(entryLayer(selectedSkill ?? undefined));
    const editLocation = layer ? editableLayer(layer) : listedLocation;

    const saveForm = async (value: SkillFormValue) => {
        if (!onSaveSkill) return;
        setFormError(null);
        try {
            await onSaveSkill(value);
            setForm(null);
        } catch (e) {
            setFormError(e instanceof Error ? e.message : String(e));
        }
    };

    const editable = selectedSkill?.editable === true && listedLocation !== undefined;
    const canEdit = editable && editLocation !== undefined && contentEditable !== false;
    // Creation writes into one layer, so it needs a layer to write into: the
    // builtin layer is read-only, and the aggregate (effective) view has no
    // layer of its own. Same rule the agents pane follows.
    const canCreate =
        onSaveSkill !== undefined && editorScope !== undefined && editorScope !== "builtin";

    const confirmDeleteSelected = async () => {
        if (!selectedSkill || !onDeleteSkill || !listedLocation) return;
        setActionError(null);
        try {
            await onDeleteSkill(selectedSkill.name, listedLocation);
            setConfirmDelete(false);
        } catch (e) {
            setActionError(e instanceof Error ? e.message : String(e));
        }
    };

    return (
        <div className="skills-pane catalog-pane">
            <div className="skills-list catalog-list">
                <PaneHeader
                    title={t("activity.skills")}
                    count={totalCount}
                    shownCount={skills.length}
                    query={query}
                    onQueryChange={onQueryChange}
                    note={
                        overrideDiagnostics.length > 0 ? (
                            <span className="skills-override-note" role="status">
                                {t("activity.skillsDiagnosticsOverrideTitle", {
                                    count: overrideDiagnostics.length,
                                })}
                            </span>
                        ) : null
                    }
                >
                    {canCreate && (
                        <IconButton
                            title={t("skills.form.newTitle")}
                            aria-label={t("skills.form.newTitle")}
                            onClick={() => setForm({ mode: "new" })}
                        >
                            <Plus size={14} aria-hidden="true" />
                        </IconButton>
                    )}
                </PaneHeader>
                {worktreeFallbackPath && (
                    <Callout tone="info">
                        {t("configModal.worktreeFallbackNotice", { path: worktreeFallbackPath })}
                    </Callout>
                )}
                {skillsError && <Callout tone="danger">{skillsError}</Callout>}
                <div className="skills-list-body">
                    {problemDiagnostics.length > 0 && (
                        <div className="skills-diagnostics" role="status">
                            <div className="skills-diagnostics-title">
                                {t("activity.skillsDiagnosticsTitle")}
                            </div>
                            {problemDiagnostics.map((d) => (
                                <div
                                    key={`${d.code}:${d.path}:${d.message}`}
                                    className="skills-diagnostic-item"
                                >
                                    <div className="skills-diagnostic-message">{d.message}</div>
                                    <div className="skills-diagnostic-path">{d.path}</div>
                                </div>
                            ))}
                        </div>
                    )}
                    {skills.length === 0 ? (
                        <EmptyState
                            title={
                                query ? t("activity.skillsNoMatch") : t("activity.skillsEmptyState")
                            }
                            description={query ? undefined : t("activity.skillsEmptyHint")}
                        />
                    ) : (
                        <div className="skills-card-grid catalog-grid">
                            {skills.map((skill) => {
                                const key = catalogEntryKey(skill, skill.name);
                                const ref = entryLayer(skill);
                                const dir =
                                    ref?.layer === "associated" ? ref.associatedDir : undefined;
                                const isActive = selectedSkill === skill;
                                return (
                                    <button
                                        key={key}
                                        type="button"
                                        className={`ui-list-row skills-list-item${isActive ? " active is-active" : ""}${skill.shadowed ? " ui-list-row--shadowed" : ""}`}
                                        aria-current={isActive ? "true" : undefined}
                                        onClick={() => onSelect(skill.name, key)}
                                    >
                                        <span className="ui-list-row__head">
                                            <span
                                                className="ui-list-row__name skills-list-item-name"
                                                title={skill.name}
                                            >
                                                {skill.name}
                                            </span>
                                            {skill.shadowed && (
                                                <ShadowedBadge shadowedBy={skill.shadowedBy} />
                                            )}
                                        </span>
                                        <span className="ui-list-row__desc skills-list-item-description">
                                            {skill.description || t("tools.noDescription")}
                                        </span>
                                        <span className="ui-list-row__meta skills-list-item-meta">
                                            <Badge tone="neutral" size="xs">
                                                {ref?.layer === "builtin"
                                                    ? t("activity.skillsSourceBuiltin")
                                                    : t("activity.skillsSourceUser")}
                                            </Badge>
                                            <CatalogLayerBadge layer={ref} />
                                            {dir && (
                                                <Badge tone="inherit" size="xs" title={dir}>
                                                    {dir}
                                                </Badge>
                                            )}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
            <div className="skills-detail catalog-detail">
                {selectedSkill !== null && editable && (
                    <div className="skills-detail-actions">
                        {canEdit && (
                            <Button
                                size="sm"
                                variant="ghost"
                                disabled={contentLoading || contentError !== null}
                                onClick={() => {
                                    if (!editLocation) return;
                                    const fm = frontmatter;
                                    setForm({
                                        mode: "edit",
                                        existing: {
                                            layer: editLocation,
                                            name: selectedSkill.name,
                                            description:
                                                typeof fm.description === "string"
                                                    ? fm.description
                                                    : selectedSkill.description,
                                            whenToUse:
                                                typeof fm.whenToUse === "string"
                                                    ? fm.whenToUse
                                                    : undefined,
                                            runAs: fm.runAs === "subagent" ? "subagent" : "inline",
                                            inlineOnly: fm.inlineOnly === true,
                                            allowedTools: Array.isArray(fm.allowedTools)
                                                ? fm.allowedTools.filter(
                                                      (v): v is string => typeof v === "string",
                                                  )
                                                : undefined,
                                            model:
                                                typeof fm.model === "string" ? fm.model : undefined,
                                            body: contentBody,
                                        },
                                    });
                                }}
                            >
                                {t("skills.form.editTitle")}
                            </Button>
                        )}
                        {onDeleteSkill && (
                            <Button
                                size="sm"
                                variant="danger"
                                onClick={() => setConfirmDelete(true)}
                            >
                                {t("skills.form.delete")}
                            </Button>
                        )}
                    </div>
                )}
                {actionError && (
                    <p className="skills-detail-content-error" role="alert">
                        {actionError}
                    </p>
                )}
                {!selectedSkill ? (
                    <EmptyState title={t("tools.skillsSelectToView")} />
                ) : (
                    <div className="ui-detail-card">
                        <h2 className="skills-detail-name">{selectedSkill.name}</h2>
                        {(selectedSkill.disableModelInvocation || selectedSkill.shadowed) && (
                            <div className="skills-detail-meta">
                                {selectedSkill.disableModelInvocation && (
                                    <Badge tone="neutral" size="xs">
                                        {t("activity.contentNotEditable")}
                                    </Badge>
                                )}
                                {selectedSkill.shadowed && (
                                    <ShadowedBadge shadowedBy={selectedSkill.shadowedBy} />
                                )}
                            </div>
                        )}
                        <p className="skills-detail-description">
                            {selectedSkill.description || t("tools.noDescription")}
                        </p>
                        <CatalogDetailMetadata
                            layer={entryLayer(selectedSkill)}
                            filePath={selectedSkill.filePath}
                            shadowedBy={selectedSkill.shadowedBy}
                        />
                        <div className="skills-detail-content-label">
                            {t("activity.contentLabel")}
                        </div>
                        {contentLoading ? (
                            <p className="skills-detail-loading">{t("activity.loading")}</p>
                        ) : contentError ? (
                            <p className="skills-detail-content-error" role="alert">
                                {contentError}
                            </p>
                        ) : content ? (
                            /* Frontmatter stripped: name/description are already
                               shown above, and `---` under text is setext syntax
                               that renders them as a stray heading. */
                            <AssistantMarkdown
                                className="skills-detail-content ui-code-preview"
                                text={stripFrontmatter(content)}
                            />
                        ) : null}
                    </div>
                )}
            </div>
            {onSaveSkill && form && (
                <SkillForm
                    existing={form.mode === "edit" ? form.existing : undefined}
                    saving={saving}
                    fixedScope={editorScope === "builtin" ? undefined : editorScope}
                    associatedDirs={associatedDirs}
                    error={formError}
                    onSave={saveForm}
                    onCancel={() => setForm(null)}
                />
            )}
            <ConfirmModal
                open={confirmDelete}
                title={t("skills.form.deleteTitle")}
                message={t("skills.form.deleteBody")}
                confirmLabel={t("skills.form.delete")}
                tone="danger"
                error={actionError}
                busy={saving}
                onConfirm={() => void confirmDeleteSelected()}
                onCancel={() => setConfirmDelete(false)}
            />
        </div>
    );
}
