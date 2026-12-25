import type { BotToolsPolicy, BotUnattendedPolicy } from "@taco-ai/protocol";
import { useT } from "../../i18n/useI18n";
import { FormField } from "../ui/FormField";
import { Select } from "../ui/Select";

export interface BotPolicyFieldsProps {
    fsTools: BotToolsPolicy["fsTools"];
    onFsToolsChange: (value: BotToolsPolicy["fsTools"]) => void;
    unattendedPolicy: BotUnattendedPolicy;
    onUnattendedPolicyChange: (value: BotUnattendedPolicy) => void;
    shell?: BotToolsPolicy["shell"];
    onShellChange?: (value: BotToolsPolicy["shell"]) => void;
    subagents?: BotToolsPolicy["subagents"];
    onSubagentsChange?: (value: BotToolsPolicy["subagents"]) => void;
}

export function BotPolicyFields({
    fsTools,
    onFsToolsChange,
    unattendedPolicy,
    onUnattendedPolicyChange,
    shell,
    onShellChange,
    subagents,
    onSubagentsChange,
}: BotPolicyFieldsProps) {
    const { t } = useT();
    const showToolSelects =
        shell !== undefined &&
        onShellChange !== undefined &&
        subagents !== undefined &&
        onSubagentsChange !== undefined;

    return (
        <>
            <div className="bot-modal-row">
                <FormField label={t("bots.fsToolsLabel")}>
                    <Select
                        value={fsTools}
                        onValueChange={(v) => onFsToolsChange(v as BotToolsPolicy["fsTools"])}
                        label={t("bots.fsToolsLabel")}
                        options={[
                            { value: "allow", label: t("bots.fsAllow") },
                            { value: "read-only", label: t("bots.fsReadOnly") },
                            { value: "deny", label: t("bots.fsDeny") },
                        ]}
                    />
                </FormField>
                <FormField
                    label={t("bots.unattendedPolicyLabel")}
                    hint={t("bots.unattendedPolicyHint")}
                >
                    <Select
                        value={unattendedPolicy}
                        onValueChange={(v) => onUnattendedPolicyChange(v as BotUnattendedPolicy)}
                        label={t("bots.unattendedPolicyLabel")}
                        options={[
                            { value: "read-only", label: t("bots.unattendedReadOnly") },
                            {
                                value: "queue-approval",
                                label: t("bots.unattendedQueueApproval"),
                            },
                            { value: "allow-scoped", label: t("bots.unattendedAllowScoped") },
                        ]}
                    />
                </FormField>
            </div>
            {showToolSelects && (
                <div className="bot-modal-row">
                    <FormField label={t("bots.shellLabel")}>
                        <Select
                            value={shell}
                            onValueChange={(v) => onShellChange(v as BotToolsPolicy["shell"])}
                            label={t("bots.shellLabel")}
                            options={[
                                { value: "allow", label: t("bots.shellAllowShort") },
                                { value: "deny", label: t("bots.shellDenyShort") },
                            ]}
                        />
                    </FormField>
                    <FormField label={t("bots.subagentsLabel")}>
                        <Select
                            value={subagents}
                            onValueChange={(v) =>
                                onSubagentsChange(v as BotToolsPolicy["subagents"])
                            }
                            label={t("bots.subagentsLabel")}
                            options={[
                                { value: "allow", label: t("bots.subagentsAllowShort") },
                                { value: "deny", label: t("bots.subagentsDenyShort") },
                            ]}
                        />
                    </FormField>
                </div>
            )}
            {unattendedPolicy === "queue-approval" && (
                <p className="bot-modal-hint" role="note">
                    {t("bots.unattendedQueueApprovalHonestHint")}
                </p>
            )}
        </>
    );
}
