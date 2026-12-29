/**
 * SkillForm — create/edit <skillsDir>/<name>/SKILL.md; directory name is identity (loader rejects frontmatter name differing from parent dir).
 * Target dir chosen by scope: global library, workspace .taco/skills, or an associated dir granted skills layer.
 */

import type { AgentScope, EditableLayerRef } from "@taco-ai/protocol";
import { useMemo, useState } from "react";
import { dirtyModalConfirm, useT } from "../../i18n/useI18n";
import { Button } from "../ui/Button";
import { FormField } from "../ui/FormField";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";
import { TextInput } from "../ui/TextInput";

/** What the form produces; the pane adds the workspace. */
export interface SkillFormValue {
    /** The layer the skill lives in; the associated variant pins its directory. */
    layer: EditableLayerRef;
    name: string;
    description: string;
    whenToUse?: string;
    runAs?: "inline" | "subagent";
    inlineOnly?: boolean;
    allowedTools?: string[];
    model?: string;
    body: string;
}

export interface SkillFormProps {
    /** Edit mode: prefill from the existing skill. Undefined = create. */
    existing?: SkillFormValue;
    /** While saving, the action buttons are disabled to prevent double submits. */
    saving?: boolean;
    /** Set by the pane's scope tabs to prevent writes landing in another layer. */
    fixedScope?: AgentScope;
    /** The associated directories the user granted the skills layer to. */
    associatedDirs?: ReadonlyArray<string>;
    /** Save errors (RPC-level) are shown in the form so the draft survives. */
    error?: string | null;
    onSave: (value: SkillFormValue) => void | Promise<void>;
    onCancel: () => void;
}

const NAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** Parse the comma-separated tool list the form takes. */
function parseTools(raw: string): string[] | undefined {
    const names = raw
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
    return names.length > 0 ? names : undefined;
}

export function SkillForm(props: SkillFormProps) {
    const { t } = useT();
    const isEdit = props.existing !== undefined;
    const locationLocked = isEdit || props.fixedScope !== undefined;
    const initialScope = props.existing?.layer.layer ?? props.fixedScope ?? "workspace";
    const initialDir =
        props.existing?.layer.layer === "associated"
            ? props.existing.layer.associatedDir
            : (props.associatedDirs?.[0] ?? "");
    const initialName = props.existing?.name ?? "";
    const initialDescription = props.existing?.description ?? "";
    const initialWhenToUse = props.existing?.whenToUse ?? "";
    const initialRunAs = props.existing?.runAs ?? "inline";
    const initialInlineOnly = props.existing?.inlineOnly ?? false;
    const initialTools = props.existing?.allowedTools?.join(", ") ?? "";
    const initialModel = props.existing?.model ?? "";
    const initialBody = props.existing?.body ?? "";

    const [scope, setScope] = useState<AgentScope>(initialScope);
    const [dir, setDir] = useState(initialDir);
    const [name, setName] = useState(initialName);
    const [description, setDescription] = useState(initialDescription);
    const [whenToUse, setWhenToUse] = useState(initialWhenToUse);
    const [runAs, setRunAs] = useState<"inline" | "subagent">(initialRunAs);
    const [inlineOnly, setInlineOnly] = useState(initialInlineOnly);
    const [tools, setTools] = useState(initialTools);
    const [model, setModel] = useState(initialModel);
    const [body, setBody] = useState(initialBody);
    const isDirty =
        scope !== initialScope ||
        dir !== initialDir ||
        name !== initialName ||
        description !== initialDescription ||
        whenToUse !== initialWhenToUse ||
        runAs !== initialRunAs ||
        inlineOnly !== initialInlineOnly ||
        tools !== initialTools ||
        model !== initialModel ||
        body !== initialBody;

    const scopes = useMemo<AgentScope[]>(
        () =>
            props.fixedScope !== undefined
                ? [props.fixedScope]
                : props.associatedDirs && props.associatedDirs.length > 0
                  ? ["global", "workspace", "associated"]
                  : ["global", "workspace"],
        [props.fixedScope, props.associatedDirs],
    );

    const trimmedName = name.trim();
    const nameError = useMemo(() => {
        if (trimmedName === "") return undefined;
        if (!NAME_PATTERN.test(trimmedName)) return t("skills.form.nameInvalid");
        if (trimmedName.length > 64) return t("skills.form.nameTooLong");
        if (trimmedName.includes("--")) return t("skills.form.nameInvalid");
        return undefined;
    }, [trimmedName, t]);

    const descriptionError =
        description.trim() === "" ? t("skills.form.descriptionRequired") : undefined;
    const bodyError = body.trim() === "" ? t("skills.form.bodyRequired") : undefined;
    const conflictError =
        inlineOnly && runAs === "subagent" ? t("skills.form.inlineOnlyConflict") : undefined;
    const dirError =
        scope === "associated" && dir === "" ? t("skills.form.dirRequired") : undefined;

    const valid =
        trimmedName !== "" &&
        nameError === undefined &&
        descriptionError === undefined &&
        bodyError === undefined &&
        conflictError === undefined &&
        dirError === undefined;

    const save = async () => {
        if (!valid || props.saving) return;
        await props.onSave({
            layer:
                scope === "associated"
                    ? { layer: "associated", associatedDir: dir }
                    : { layer: scope },
            name: trimmedName,
            description: description.trim(),
            ...(whenToUse.trim() !== "" ? { whenToUse: whenToUse.trim() } : {}),
            runAs,
            ...(inlineOnly ? { inlineOnly: true } : {}),
            ...(parseTools(tools) !== undefined ? { allowedTools: parseTools(tools) } : {}),
            ...(model.trim() !== "" ? { model: model.trim() } : {}),
            body,
        });
    };

    return (
        <Modal
            open
            onClose={props.onCancel}
            dismissible={!props.saving}
            dirty={isDirty}
            dirtyConfirm={dirtyModalConfirm(t)}
            title={isEdit ? t("skills.form.editTitle") : t("skills.form.newTitle")}
            description={t("skills.form.description")}
            className="skill-form-modal"
            actions={
                <>
                    <Button variant="ghost" onClick={props.onCancel} disabled={props.saving}>
                        {t("skills.form.cancel")}
                    </Button>
                    <Button
                        variant="primary"
                        onClick={() => void save()}
                        disabled={props.saving || !valid}
                    >
                        {props.saving ? t("app.saving") : t("skills.form.save")}
                    </Button>
                </>
            }
        >
            {props.error && (
                <div className="ui-form-error" role="alert">
                    {props.error}
                </div>
            )}
            {(!locationLocked || isEdit) && (
                <FormField label={t("skills.form.scope")} hint={t("skills.form.scopeHint")}>
                    <Select
                        value={scope}
                        onValueChange={(v) => setScope(v as AgentScope)}
                        options={scopes.map((value) => ({
                            value,
                            label: t(`agents.scope.${value}`),
                        }))}
                        label={t("skills.form.scope")}
                        disabled={isEdit}
                    />
                </FormField>
            )}
            {scope === "associated" && (
                <FormField
                    label={t("skills.form.associatedDir")}
                    hint={t("skills.form.associatedDirHint")}
                    error={dirError}
                >
                    <Select
                        value={dir}
                        onValueChange={setDir}
                        options={(props.associatedDirs ?? []).map((value) => ({
                            value,
                            label: value,
                        }))}
                        label={t("skills.form.associatedDir")}
                        disabled={isEdit}
                    />
                </FormField>
            )}
            <FormField
                label={t("skills.form.name")}
                hint={t("skills.form.nameHint")}
                error={nameError}
            >
                <TextInput
                    value={name}
                    aria-label={t("skills.form.name")}
                    // The name is the skill's directory, so changing it would
                    // create a second skill instead of renaming this one.
                    disabled={isEdit}
                    onChange={(e) => setName(e.target.value)}
                />
            </FormField>
            <FormField
                label={t("skills.form.descriptionLabel")}
                hint={t("skills.form.descriptionHint")}
                error={descriptionError}
            >
                <TextInput
                    value={description}
                    aria-label={t("skills.form.descriptionLabel")}
                    onChange={(e) => setDescription(e.target.value)}
                />
            </FormField>
            <FormField label={t("skills.form.whenToUse")} hint={t("skills.form.whenToUseHint")}>
                <TextInput
                    value={whenToUse}
                    aria-label={t("skills.form.whenToUse")}
                    onChange={(e) => setWhenToUse(e.target.value)}
                />
            </FormField>
            <FormField label={t("skills.form.runAs")} hint={t("skills.form.runAsHint")}>
                <Select
                    value={runAs}
                    onValueChange={(v) => setRunAs(v as "inline" | "subagent")}
                    options={[
                        { value: "inline", label: t("skills.form.runAsInline") },
                        { value: "subagent", label: t("skills.form.runAsSubagent") },
                    ]}
                    label={t("skills.form.runAs")}
                />
            </FormField>
            <FormField label={t("skills.form.inlineOnly")} hint={t("skills.form.inlineOnlyHint")}>
                <Switch
                    checked={inlineOnly}
                    onChange={setInlineOnly}
                    label={t("skills.form.inlineOnly")}
                />
            </FormField>
            {conflictError && (
                <div className="ui-form-error" role="alert">
                    {conflictError}
                </div>
            )}
            <FormField
                label={t("skills.form.allowedTools")}
                hint={t("skills.form.allowedToolsHint")}
            >
                <TextInput
                    value={tools}
                    aria-label={t("skills.form.allowedTools")}
                    onChange={(e) => setTools(e.target.value)}
                />
            </FormField>
            <FormField label={t("skills.form.model")} hint={t("skills.form.modelHint")}>
                <TextInput
                    value={model}
                    aria-label={t("skills.form.model")}
                    onChange={(e) => setModel(e.target.value)}
                />
            </FormField>
            <FormField
                label={t("skills.form.body")}
                hint={t("skills.form.bodyHint")}
                error={bodyError}
            >
                <Textarea
                    value={body}
                    rows={12}
                    aria-label={t("skills.form.body")}
                    onChange={(e) => setBody(e.target.value)}
                />
            </FormField>
        </Modal>
    );
}
