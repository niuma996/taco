import { BUILTIN_READ_ONLY_COMMANDS } from "@taco-ai/protocol";
import { X } from "lucide-react";
import { useState } from "react";
import { useGlobalConfig } from "../../hooks/primitives/useGlobalConfig.ts";
import { useSaveConfigPatch } from "../../hooks/primitives/useSaveConfigPatch.ts";
import { useT } from "../../i18n/useI18n.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import type { ClientRuleValidationError } from "../../lib/commandPermissionRuleClient.ts";
import { validatePermissionRuleClient } from "../../lib/commandPermissionRuleClient.ts";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton.tsx";
import { RuleChip } from "../ui/RuleChip.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Select } from "../ui/Select.tsx";
import { SettingsRow, SettingsSection } from "../ui/SettingsSection.tsx";
import { TextInput } from "../ui/TextInput.tsx";

export interface PermissionsTabProps {
    client: TacoClient;
}

export function PermissionsTab({ client }: PermissionsTabProps) {
    const { global } = useGlobalConfig();
    const { save, saving, error } = useSaveConfigPatch(client);
    const { t } = useT();
    const config = global.commandPermissions ?? { mode: "ask" as const, allow: [], deny: [] };
    const allow = config.allow ?? [];
    const deny = config.deny ?? [];

    const safeMode: "ask" | "auto" = config.mode === "auto" ? "auto" : "ask";

    const [newRule, setNewRule] = useState("");
    const [ruleError, setRuleError] = useState<ClientRuleValidationError | null>(null);
    const [list, setList] = useState<"allow" | "deny">("allow");
    /** Rule text awaiting the shared confirm dialog — removal edits config. */
    const [pendingRemove, setPendingRemove] = useState<string | null>(null);

    function addRule() {
        const result = validatePermissionRuleClient(newRule, {
            allowShellWrapper: list === "deny",
        });
        if (!result.valid) {
            setRuleError(result.reason);
            return;
        }
        setRuleError(null);
        void save({
            kind: "global",
            patch: {
                commandPermissionsEdit: {
                    [list === "allow" ? "addAllow" : "addDeny"]: [result.canonical],
                },
            },
        })
            // Keep the input on failure so the rule is not lost; the hook shows the error.
            .then(() => setNewRule(""))
            .catch(() => {});
    }

    function removeRule(rule: string) {
        void save({
            kind: "global",
            patch: {
                commandPermissionsEdit: {
                    [list === "allow" ? "removeAllow" : "removeDeny"]: [rule],
                },
            },
        }).catch(() => {});
    }

    return (
        <section className="settings-tab">
            <SettingsSection title={t("settings.permissionsMode")}>
                <p className="settings-tab-desc">{t("settings.permissionsDesc")}</p>
                <SegmentedControl
                    label={t("settings.permissionsMode")}
                    value={safeMode}
                    options={[
                        { value: "ask", label: t("settings.permissionsAsk"), disabled: saving },
                        { value: "auto", label: t("settings.permissionsAuto"), disabled: saving },
                    ]}
                    onValueChange={(mode) =>
                        void save({
                            kind: "global",
                            patch: {
                                commandPermissionsEdit: { mode },
                            },
                        }).catch(() => {})
                    }
                />
                <p className="settings-tab-desc">
                    {safeMode === "auto"
                        ? t("settings.permissionsAutoDesc")
                        : t("settings.permissionsAskDesc")}
                </p>
            </SettingsSection>
            <SettingsSection title={t("settings.permissionsRulesSection")}>
                <p className="settings-tab-desc">{t("settings.permissionsRules")}</p>
                <SettingsRow
                    title={t("settings.permissionsRuleType")}
                    control={
                        <Select
                            value={list}
                            disabled={saving}
                            onValueChange={(v) => setList(v as "allow" | "deny")}
                            options={[
                                { value: "allow", label: t("settings.permissionsAllowList") },
                                { value: "deny", label: t("settings.permissionsDenyList") },
                            ]}
                            label={t("settings.permissionsRuleType")}
                        />
                    }
                />
                <div className="permission-rule-composer">
                    <TextInput
                        type="text"
                        value={newRule}
                        disabled={saving}
                        placeholder={t("settings.permissionsRulePlaceholder")}
                        onChange={(e) => {
                            setNewRule(e.target.value);
                            if (ruleError) setRuleError(null);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === "Enter") addRule();
                        }}
                    />
                    <Button
                        type="button"
                        disabled={saving || newRule.trim().length === 0}
                        onClick={addRule}
                    >
                        {t("settings.permissionsAddRule")}
                    </Button>
                </div>
                {ruleError && (
                    <Callout tone="warn" role="alert">
                        {ruleError.kind === "empty"
                            ? t("settings.permissionsRuleErrorEmpty")
                            : t("settings.permissionsRuleErrorShellWrapper", {
                                  shell: ruleError.shell,
                              })}
                    </Callout>
                )}
                {(list === "allow" ? allow : deny).length === 0 ? (
                    <EmptyState title={t("settings.permissionsNoRules")} />
                ) : (
                    <ul className="permission-rule-list" key={list}>
                        {(list === "allow" ? allow : deny).map((rule: string) => (
                            <li key={rule}>
                                <RuleChip>{rule}</RuleChip>
                                <IconButton
                                    tone="danger"
                                    disabled={saving}
                                    title={t("settings.permissionsRemoveRule")}
                                    aria-label={t("settings.permissionsRemoveRule")}
                                    onClick={() => setPendingRemove(rule)}
                                >
                                    <X size={12} aria-hidden="true" />
                                </IconButton>
                            </li>
                        ))}
                    </ul>
                )}
                <details className="permission-builtin">
                    <summary>{t("settings.permissionsBuiltinAllowList")}</summary>
                    <p className="settings-tab-desc">
                        {t("settings.permissionsBuiltinAllowListDesc")}
                    </p>
                    <div className="permission-builtin-badges">
                        {BUILTIN_READ_ONLY_COMMANDS.map((command) => (
                            <Badge key={command} tone="neutral" size="xs">
                                {command}
                            </Badge>
                        ))}
                    </div>
                </details>
            </SettingsSection>
            {saving && <span className="settings-saving">{t("app.saving")}</span>}
            {error && (
                <Callout tone="warn" role="alert">
                    {error}
                </Callout>
            )}
            <ConfirmModal
                open={pendingRemove !== null}
                title={t("settings.permissionsRemoveConfirmTitle")}
                message={pendingRemove ?? ""}
                confirmLabel={t("settings.permissionsRemoveConfirm")}
                cancelLabel={t("settings.permissionsCancel")}
                onConfirm={() => {
                    const rule = pendingRemove;
                    setPendingRemove(null);
                    if (rule !== null) removeRule(rule);
                }}
                onCancel={() => setPendingRemove(null)}
            />
        </section>
    );
}
