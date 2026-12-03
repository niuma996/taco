/**
 * SkillsPane — skill list panel (shown when mainView = 'skills').
 *
 * Left column: fixed header (title + count + search) above scrollable cards;
 * right column: detail view (name, description, path, markdown content). Pure
 * view — content fetching lives in ConfigurationSkillsController; header/search use PaneHeader.
 */

import type {
    AgentScope,
    CatalogScope,
    LayerRef,
    SkillDiagnosticEntry,
    SkillEntry,
} from "@taco-ai/protocol";
import { Plus } from "lucide-react";
import { useState } from "react";
import { AssistantMarkdown } from "../components/AssistantMarkdown";
import { ConfirmModal } from "../components/ConfirmModal";
import { PaneHeader } from "../components/PaneHeader";
import { SkillForm, type SkillFormValue } from "../components/skills/SkillForm";
import { IconButton } from "../components/ui/IconButton";
import { useT } from "../i18n/useI18n";
import { editorLocation, entryLayer } from "../lib/configurationScope";
import { stripFrontmatter } from "../lib/markdownHelpers";

export interface SkillsPaneProps {
    skills: SkillEntry[];
    totalCount: number;
    skillsError: string | null;
    query: string;
    onQueryChange: (q: string) => void;
    diagnostics: SkillDiagnosticEntry[];
    selectedName: string | null;
    onSelect: (name: string) => void;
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
    saving?: boolean;
    onSaveSkill?: (value: SkillFormValue) => Promise<void>;
    onDeleteSkill?: (name: string, scope?: AgentScope, dir?: string) => Promise<void>;
}

export function SkillsPane({
    skills,
    totalCount,
    skillsError,
    query,
    onQueryChange,
    diagnostics,
    selectedName,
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
    saving,
    onSaveSkill,
    onDeleteSkill,
}: SkillsPaneProps) {
    const { t } = useT();
    const selected = selectedName ?? skills[0]?.name ?? null;
    const selectedSkill = skills.find((s) => s.name === selected) ?? null;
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

    const listedLocation = editorLocation(entryLayer(selectedSkill ?? undefined));
    const editLocation = layer ? editorLocation(layer) : listedLocation;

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
            await onDeleteSkill(selectedSkill.name, listedLocation.scope, listedLocation.dir);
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
                {skillsError && (
                    <div className="error-banner" role="alert">
                        {skillsError}
                    </div>
                )}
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
                        <div className="ui-empty">
                            {query ? (
                                t("activity.skillsNoMatch")
                            ) : (
                                <>
                                    {t("activity.skillsEmptyState")}
                                    <br />
                                    {t("activity.skillsEmptyHint")}
                                </>
                            )}
                        </div>
                    ) : (
                        <div className="skills-card-grid catalog-grid">
                            {skills.map((skill) => {
                                const ref = entryLayer(skill);
                                const dir =
                                    ref?.layer === "associated" ? ref.associatedDir : undefined;
                                return (
                                    <button
                                        key={skill.name}
                                        type="button"
                                        className={`skills-list-item${selected === skill.name ? " active" : ""}`}
                                        aria-current={selected === skill.name ? "true" : undefined}
                                        onClick={() => onSelect(skill.name)}
                                    >
                                        <span className="skills-list-item-name">{skill.name}</span>
                                        <span className="skills-list-item-description">
                                            {skill.description || t("tools.noDescription")}
                                        </span>
                                        <span className="skills-list-item-meta">
                                            <span className="skills-list-item-source">
                                                {skill.source === "builtin"
                                                    ? t("activity.skillsSourceBuiltin")
                                                    : t("activity.skillsSourceUser")}
                                            </span>
                                            {ref && ref.layer !== "builtin" && (
                                                <span className="skills-list-item-source">
                                                    {t(`configScope.${ref.layer}`)}
                                                </span>
                                            )}
                                            {dir && (
                                                <span
                                                    className="skills-list-item-source"
                                                    title={dir}
                                                >
                                                    {dir}
                                                </span>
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
                            <button
                                type="button"
                                className="skills-detail-action"
                                disabled={contentLoading || contentError !== null}
                                onClick={() => {
                                    if (!editLocation) return;
                                    const fm = frontmatter;
                                    setForm({
                                        mode: "edit",
                                        existing: {
                                            ...editLocation,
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
                            </button>
                        )}
                        {onDeleteSkill && (
                            <button
                                type="button"
                                className="skills-detail-action"
                                onClick={() => setConfirmDelete(true)}
                            >
                                {t("skills.form.delete")}
                            </button>
                        )}
                    </div>
                )}
                {actionError && (
                    <p className="skills-detail-content-error" role="alert">
                        {actionError}
                    </p>
                )}
                {!selectedSkill ? (
                    <div className="skills-detail-placeholder">{t("tools.skillsSelectToView")}</div>
                ) : (
                    <>
                        <h2 className="skills-detail-name">{selectedSkill.name}</h2>
                        {selectedSkill.disableModelInvocation && (
                            <p className="skills-detail-meta">
                                <span className="skills-detail-tag">
                                    {t("activity.contentNotEditable")}
                                </span>
                            </p>
                        )}
                        <p className="skills-detail-description">
                            {selectedSkill.description || t("tools.noDescription")}
                        </p>
                        <div className="skills-detail-path-label">
                            {t("activity.contentPathLabel")}
                        </div>
                        <p className="skills-detail-path">
                            <code>{selectedSkill.filePath}</code>
                        </p>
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
                                className="skills-detail-content"
                                text={stripFrontmatter(content)}
                            />
                        ) : null}
                    </>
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
