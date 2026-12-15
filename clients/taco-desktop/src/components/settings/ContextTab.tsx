/**
 * ContextTab — Settings "项目约定" tab.
 *
 * Toggle project-context instructions injection (CLAUDE.md / AGENTS.md /
 * DESIGN.md) and per-file enable switches. Writes go through the existing
 * `settings.write` RPC; the sidecar merges the patch per-leaf so a partial
 * patch flips only the named file (matches `compaction`'s merge semantics).
 * The UI still sends the full draft each time — simpler and consistent.
 */

import { useState } from "react";
import { useGlobalConfig } from "../../hooks/primitives/useGlobalConfig.ts";
import { useSaveConfigPatch } from "../../hooks/primitives/useSaveConfigPatch.ts";
import { useT } from "../../i18n/useI18n.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import { Callout } from "../ui/Callout.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { SettingsRow, SettingsSection } from "../ui/SettingsSection.tsx";
import { Switch } from "../ui/Switch.tsx";

export interface ContextTabProps {
    client: TacoClient;
}

interface DraftFiles {
    claudeMd: boolean;
    agentsMd: boolean;
    designMd: boolean;
}

interface DraftInstructions {
    enabled: boolean;
    files: DraftFiles;
    inheritToSubagents: boolean;
}

type FileKey = keyof DraftFiles;

/** The instruction files TACO can inject, in the order they are listed. */
const FILES: ReadonlyArray<{ key: FileKey; name: string }> = [
    { key: "claudeMd", name: "CLAUDE.md" },
    { key: "agentsMd", name: "AGENTS.md" },
    { key: "designMd", name: "DESIGN.md" },
];

/** Default values when the user has not configured the field — mirrors the
 *  sidecar's `DEFAULT_INSTRUCTIONS_CONFIG` so the UI shows the documented
 *  defaults before any patch lands. */
const DEFAULT_DRAFT: DraftInstructions = {
    enabled: true,
    files: { claudeMd: true, agentsMd: true, designMd: false },
    inheritToSubagents: true,
};

function mergeDraft(view: unknown): DraftInstructions {
    // `state.global.instructions` may be undefined (file absent or never
    // patched). Treat as defaults rather than throwing — the UI should
    // always render, even if settings.write has never been called.
    if (!view || typeof view !== "object") return { ...DEFAULT_DRAFT };
    const v = view as Record<string, unknown>;
    const files = (v.files as Record<string, unknown> | undefined) ?? {};
    return {
        enabled: typeof v.enabled === "boolean" ? v.enabled : DEFAULT_DRAFT.enabled,
        files: {
            claudeMd:
                typeof files.claudeMd === "boolean" ? files.claudeMd : DEFAULT_DRAFT.files.claudeMd,
            agentsMd:
                typeof files.agentsMd === "boolean" ? files.agentsMd : DEFAULT_DRAFT.files.agentsMd,
            designMd:
                typeof files.designMd === "boolean" ? files.designMd : DEFAULT_DRAFT.files.designMd,
        },
        inheritToSubagents:
            typeof v.inheritToSubagents === "boolean"
                ? v.inheritToSubagents
                : DEFAULT_DRAFT.inheritToSubagents,
    };
}

export function ContextTab(props: ContextTabProps) {
    const state = useGlobalConfig();
    const { save, saving, error } = useSaveConfigPatch(props.client);
    const { t } = useT();
    /** Which instruction file the switch below the segment controls. */
    const [selectedFile, setSelectedFile] = useState<FileKey>("claudeMd");

    const draft = mergeDraft(state.global.instructions);

    // Send the full draft each save — the sidecar's `mergeInstructionsPatch`
    // merges per-leaf, so unchanged inner flags keep their previous value.
    // Sending the whole draft is simpler than computing a minimal patch and
    // keeps the UI logic free of merge-awareness.
    const saveDraft = async (next: DraftInstructions): Promise<void> => {
        await save({ kind: "global", patch: { instructions: next } });
    };

    const updateAndSave = (
        patch: Partial<Omit<DraftInstructions, "files">> & { files?: Partial<DraftFiles> },
    ): void => {
        void saveDraft({ ...draft, ...patch, files: { ...draft.files, ...patch.files } });
    };

    const setFile = (key: FileKey, next: boolean): void => {
        const files = { ...draft.files };
        files[key] = next;
        updateAndSave({ files });
    };

    const selected = FILES.find((file) => file.key === selectedFile) ?? FILES[0];

    return (
        <section className="settings-tab">
            <Callout tone="info">{t("settings.contextBoundary")}</Callout>
            <SettingsSection title={t("settings.contextTitle")}>
                <p className="settings-tab-desc">{t("settings.contextDesc")}</p>
                <SettingsRow
                    title={t("settings.contextEnabled")}
                    description={t("settings.contextEnabledDesc")}
                    control={
                        <Switch
                            checked={draft.enabled}
                            disabled={saving}
                            onChange={(next) => updateAndSave({ enabled: next })}
                            label={t("settings.contextEnabled")}
                        />
                    }
                />
                {/* Every file keeps its own state, so the segment names it —
                    the switch below edits the file the segment points at. */}
                <SegmentedControl
                    label={t("settings.contextFilesLegend")}
                    value={selectedFile}
                    onValueChange={setSelectedFile}
                    options={FILES.map((file) => ({
                        value: file.key,
                        label: `${file.name} · ${
                            draft.files[file.key]
                                ? t("settings.contextFileEnabled")
                                : t("settings.contextFileDisabled")
                        }`,
                    }))}
                />
                {selected && (
                    <SettingsRow
                        title={selected.name}
                        description={t("settings.contextFileDesc", { file: selected.name })}
                        control={
                            <Switch
                                checked={draft.files[selected.key]}
                                disabled={!draft.enabled || saving}
                                onChange={(next) => setFile(selected.key, next)}
                                label={selected.name}
                            />
                        }
                    />
                )}
                <SettingsRow
                    title={t("settings.contextInheritLabel")}
                    description={t("settings.contextInheritDesc")}
                    control={
                        <Switch
                            checked={draft.inheritToSubagents}
                            disabled={!draft.enabled || saving}
                            onChange={(next) => updateAndSave({ inheritToSubagents: next })}
                            label={t("settings.contextInheritLabel")}
                        />
                    }
                />
            </SettingsSection>
            {error && (
                <Callout tone="warn" role="alert">
                    {error}
                </Callout>
            )}
        </section>
    );
}
