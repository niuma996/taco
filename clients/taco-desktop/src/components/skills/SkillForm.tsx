/**
 * SkillForm — create or edit a SKILL.md.
 *
 * A skill is a directory: `<skillsDir>/<name>/SKILL.md`. The name doubles as
 * the directory name, and the loader rejects a frontmatter `name` that
 * differs from its parent directory — so the name field is the identity of
 * the skill, not a label.
 *
 * The target directory is chosen by scope: the global library, the
 * workspace's own `.taco/skills`, or an associated directory the user
 * granted the skills layer to.
 */

import type { AgentScope, EditableLayerRef } from "@taco-ai/protocol";
import { useMemo, useState } from "react";
import { useT } from "../../i18n/useI18n";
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
    const [scope, setScope] = useState<AgentScope>(
        props.existing?.layer.layer ?? props.fixedScope ?? "workspace",
    );
    const [dir, setDir] = useState(
        props.existing?.layer.layer === "associated"
            ? props.existing.layer.associatedDir
            : (props.associatedDirs?.[0] ?? ""),
    );
    const [name, setName] = useState(props.existing?.name ?? "");
    const [description, setDescription] = useState(props.existing?.description ?? "");
    const [whenToUse, setWhenToUse] = useState(props.existing?.whenToUse ?? "");
    const [runAs, setRunAs] = useState<"inline" | "subagent">(props.existing?.runAs ?? "inline");
    const [inlineOnly, setInlineOnly] = useState(props.existing?.inlineOnly ?? false);
    const [tools, setTools] = useState(props.existing?.allowedTools?.join(", ") ?? "");
    const [model, setModel] = useState(props.existing?.model ?? "");
    const [body, setBody] = useState(props.existing?.body ?? "");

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
