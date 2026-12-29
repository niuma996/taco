import type {
    BotGroupProfile,
    BotGroupsCreateParams,
    BotGroupsUpdateParams,
    BotProfile,
} from "@taco-ai/protocol";
import { useEffect, useRef, useState } from "react";
import { dirtyModalConfirm, useT } from "../../i18n/useI18n";
import { Button } from "../ui/Button";
import { FormField } from "../ui/FormField";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";
import { TextInput } from "../ui/TextInput";

export interface BotGroupDialogProps {
    open: boolean;
    bots: readonly BotProfile[];
    editingGroup?: BotGroupProfile | null;
    onClose: () => void;
    onCreate: (params: BotGroupsCreateParams) => Promise<void>;
    onUpdate: (params: BotGroupsUpdateParams) => Promise<void>;
}

const RELAY_OPTIONS = ["0", "1", "2", "3", "4", "6", "8", "10"] as const;

export function BotGroupDialog({
    open,
    bots,
    editingGroup,
    onClose,
    onCreate,
    onUpdate,
}: BotGroupDialogProps) {
    const { t } = useT();
    const [name, setName] = useState("");
    const [description, setDescription] = useState("");
    const [memberIds, setMemberIds] = useState<string[]>([]);
    const [relayLimit, setRelayLimit] = useState("4");
    const [allowExternalWrites, setAllowExternalWrites] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const botsRef = useRef(bots);
    botsRef.current = bots;
    const initialSnapshotRef = useRef<{
        name: string;
        description: string;
        memberIds: string[];
        relayLimit: string;
        allowExternalWrites: boolean;
    } | null>(null);

    useEffect(() => {
        if (!open) {
            initialSnapshotRef.current = null;
            return;
        }
        const snapshot = editingGroup
            ? {
                  name: editingGroup.name,
                  description: editingGroup.description,
                  memberIds: [...editingGroup.memberBotIds],
                  relayLimit: String(editingGroup.relayLimit),
                  allowExternalWrites: Boolean(editingGroup.allowExternalWrites),
              }
            : {
                  name: "",
                  description: "",
                  memberIds: botsRef.current.slice(0, 2).map((b) => b.id),
                  relayLimit: "4",
                  allowExternalWrites: false,
              };
        initialSnapshotRef.current = snapshot;
        setName(snapshot.name);
        setDescription(snapshot.description);
        setMemberIds(snapshot.memberIds);
        setRelayLimit(snapshot.relayLimit);
        setAllowExternalWrites(snapshot.allowExternalWrites);
        setError(null);
    }, [open, editingGroup]);

    const initial = initialSnapshotRef.current;
    const isDirty =
        initial !== null &&
        (name !== initial.name ||
            description !== initial.description ||
            relayLimit !== initial.relayLimit ||
            allowExternalWrites !== initial.allowExternalWrites ||
            memberIds.length !== initial.memberIds.length ||
            memberIds.some((id, idx) => id !== initial.memberIds[idx]));

    const toggleMember = (botId: string) => {
        setMemberIds((prev) =>
            prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
        );
    };

    const submit = async () => {
        if (!name.trim()) {
            setError(t("bots.groupNameRequired"));
            return;
        }
        if (memberIds.length === 0) {
            setError(t("bots.groupMembersRequired"));
            return;
        }
        setSaving(true);
        setError(null);
        try {
            const parsedRelay = Number(relayLimit);
            if (editingGroup) {
                await onUpdate({
                    groupId: editingGroup.id,
                    name: name.trim(),
                    description: description.trim(),
                    memberBotIds: memberIds,
                    relayLimit: parsedRelay,
                    allowExternalWrites,
                });
            } else {
                await onCreate({
                    name: name.trim(),
                    description: description.trim(),
                    memberBotIds: memberIds,
                    relayLimit: parsedRelay,
                    allowExternalWrites,
                });
            }
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal
            open={open}
            onClose={onClose}
            dismissible={!saving}
            dirty={isDirty}
            dirtyConfirm={dirtyModalConfirm(t)}
            title={editingGroup ? t("bots.editGroupTitle") : t("bots.createGroupTitle")}
            size="md"
            actions={
                <>
                    <Button variant="ghost" onClick={onClose} disabled={saving}>
                        {t("bots.cancel")}
                    </Button>
                    <Button variant="primary" onClick={() => void submit()} disabled={saving}>
                        {saving
                            ? t("bots.saving")
                            : editingGroup
                              ? t("bots.save")
                              : t("bots.createGroupAction")}
                    </Button>
                </>
            }
        >
            <div className="bot-modal-fields">
                <FormField label={t("bots.groupNameLabel")}>
                    <TextInput
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder={t("bots.groupNamePlaceholder")}
                        autoFocus
                    />
                </FormField>
                <FormField label={t("bots.descLabel")}>
                    <Textarea
                        rows={2}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder={t("bots.groupDescPlaceholder")}
                    />
                </FormField>
                <FormField label={t("bots.groupMembersLabel")}>
                    <fieldset className="bot-member-checklist">
                        {bots.map((bot) => {
                            const selected = memberIds.includes(bot.id);
                            return (
                                <label key={bot.id} className="bot-member-check">
                                    <input
                                        type="checkbox"
                                        checked={selected}
                                        onChange={() => toggleMember(bot.id)}
                                    />
                                    <span className="bot-member-check__name">{bot.name}</span>
                                    <span className="bot-member-check__handle">@{bot.handle}</span>
                                </label>
                            );
                        })}
                        {bots.length === 0 && (
                            <span className="bot-muted-text">{t("bots.emptyBots")}</span>
                        )}
                    </fieldset>
                </FormField>
                <FormField label={t("bots.relayLimitLabel")} hint={t("bots.relayLimitHint")}>
                    <Select
                        value={relayLimit}
                        onValueChange={setRelayLimit}
                        label={t("bots.relayLimitLabel")}
                        options={RELAY_OPTIONS.map((value) => ({ value, label: value }))}
                    />
                </FormField>
                <FormField
                    label={t("bots.groupAllowExternalWritesLabel")}
                    hint={t("bots.groupAllowExternalWritesHint")}
                >
                    <Switch
                        checked={allowExternalWrites}
                        onChange={setAllowExternalWrites}
                        label={t("bots.groupAllowExternalWritesLabel")}
                    />
                </FormField>
                {error && (
                    <p className="bot-modal-error" role="alert">
                        {error}
                    </p>
                )}
            </div>
        </Modal>
    );
}
