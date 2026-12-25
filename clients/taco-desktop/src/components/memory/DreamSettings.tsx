import { DEFAULT_MEMORY_DREAM_ARGS } from "@taco-ai/protocol";
import { useEffect, useRef, useState } from "react";
import type { MemoryDreamConfig } from "../../hooks/useMemoryPane";
import { useT } from "../../i18n/useI18n";
import {
    type DreamOptionsDraft,
    dreamArgsToDraft,
    dreamDraftToArgs,
    isValidDreamDraft,
} from "../../lib/dreamDraft";
import { Button } from "../ui/Button";
import { DreamOptionsFields } from "./DreamOptionsFields";
import type { MemoryDreamActions } from "./MemoryDreamPanel";

export function DreamSettings({
    config,
    onSave,
    open,
    onSaved,
}: {
    config: MemoryDreamConfig;
    onSave: MemoryDreamActions["onSaveConfig"];
    open: boolean;
    onSaved: () => void;
}) {
    const { t } = useT();
    const submitting = useRef(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [draft, setDraft] = useState<DreamOptionsDraft>(() => dreamArgsToDraft(config));
    const appliedConfig = useRef(config);
    useEffect(() => {
        if (isSubmitting || appliedConfig.current === config) return;
        appliedConfig.current = config;
        setDraft(dreamArgsToDraft(config));
    }, [config, isSubmitting]);

    const valid = isValidDreamDraft(draft);

    const save = async () => {
        if (submitting.current || isSubmitting || !valid) return;
        submitting.current = true;
        setIsSubmitting(true);
        try {
            const values = dreamDraftToArgs(draft);
            setSaveFailed(false);
            try {
                const next: MemoryDreamConfig = { ...DEFAULT_MEMORY_DREAM_ARGS, ...values };
                if (await onSave(next)) onSaved();
                else setSaveFailed(true);
            } catch {
                setSaveFailed(true);
            }
        } finally {
            submitting.current = false;
            setIsSubmitting(false);
        }
    };

    return (
        <div className="memory-dream-settings" hidden={!open} aria-busy={isSubmitting}>
            <DreamOptionsFields value={draft} onChange={setDraft} disabled={isSubmitting} />
            <div className="memory-dream-settings-actions">
                {saveFailed ? <span role="alert">{t("memory.dream.error.settings")}</span> : null}
                <Button
                    size="sm"
                    variant="primary"
                    disabled={!valid || isSubmitting}
                    onClick={save}
                >
                    {isSubmitting ? t("app.saving") : t("memory.dream.saveSettings")}
                </Button>
            </div>
        </div>
    );
}
