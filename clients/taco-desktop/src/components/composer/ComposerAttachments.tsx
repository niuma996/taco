import { useT } from "../../i18n/useI18n";
import type { StagedAttachment } from "../../lib/attachments";
import { AttachmentChip } from "../AttachmentChip";

export interface ComposerDropHintProps {
    dragging: boolean;
}

export function ComposerDropHint({ dragging }: ComposerDropHintProps) {
    const { t } = useT();
    if (!dragging) return null;
    return (
        <div className="attachment-drop-hint" aria-hidden="true">
            {t("input.dropFiles")}
        </div>
    );
}

export interface ComposerAttachmentsProps {
    attachments: readonly StagedAttachment[];
    disabled?: boolean;
    onRemove: (index: number) => void;
}

export function ComposerAttachments({ attachments, disabled, onRemove }: ComposerAttachmentsProps) {
    const { t } = useT();
    if (attachments.length === 0) return null;

    return (
        <div className="attachment-bar">
            {attachments.map((a, i) => (
                <AttachmentChip
                    key={a.id}
                    name={a.name}
                    size={a.size}
                    kind={a.kind}
                    previewUrl={a.previewUrl}
                    removeLabel={t("input.removeAttachment")}
                    removeDisabled={disabled}
                    onRemove={() => onRemove(i)}
                />
            ))}
        </div>
    );
}
