import {
    BUILTIN_READ_ONLY_COMMANDS,
    type GlobalConfigPatch,
    type ProviderView,
} from "@taco-ai/protocol";
import { X } from "lucide-react";
import { useState } from "react";
import { useGlobalConfig } from "../../hooks/primitives/useGlobalConfig.ts";
import { useSaveConfigPatch } from "../../hooks/primitives/useSaveConfigPatch.ts";
import { useT } from "../../i18n/useI18n.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import type { ClientRuleValidationError } from "../../lib/commandPermissionRuleClient.ts";
import {
    normalizePermissionMode,
    validatePermissionRuleClient,
} from "../../lib/commandPermissionRuleClient.ts";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton.tsx";
import { ProviderCard } from "../ui/ProviderCard.tsx";
import { RuleChip } from "../ui/RuleChip.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Select } from "../ui/Select.tsx";
import { SettingsRow, SettingsSection } from "../ui/SettingsSection.tsx";
import { Switch } from "../ui/Switch.tsx";
import { TextInput } from "../ui/TextInput.tsx";
import { DecisionProviderModal } from "./DecisionProviderModal.tsx";
import { ModelMenu } from "./ModelMenu";
import type { ModelOption, ModelSelection } from "./ModelPicker";
import { ProviderIcon } from "./ProviderIcon.tsx";

export interface PermissionsTabProps {
    client: TacoClient;
    classifierOptions?: ModelOption[];
    decisionProviders?: ProviderView[];
    onRefreshModels?: () => void;
}

export function PermissionsTab({
    client,
    classifierOptions,
    decisionProviders,
    onRefreshModels,
}: PermissionsTabProps) {
    const { global } = useGlobalConfig();
    const { save, saving, error } = useSaveConfigPatch(client);
    const { t } = useT();
    const config = global.commandPermissions ?? { mode: "ask" as const, allow: [], deny: [] };
    const allow = config.allow ?? [];
    const deny = config.deny ?? [];

    const permissionMode = normalizePermissionMode(config.mode);
    const sandboxEnabled = global.sandbox?.enabled ?? true;
    const sandboxNetwork = global.sandbox?.network ?? "allow";
    const sandboxAllowToolchainCaches = global.sandbox?.allowToolchainCaches ?? true;
    const sandboxStatus = global.sandboxStatus;
    const sandboxActive = sandboxEnabled && sandboxStatus?.available === true;
    const sandboxBasicIsolation = sandboxActive && sandboxStatus?.isolationLevel === "basic";
    const sandboxFullIsolation = sandboxActive && !sandboxBasicIsolation;
    const showLinuxTroubleshoot =
        sandboxEnabled &&
        sandboxStatus !== undefined &&
        !sandboxStatus.available &&
        (sandboxStatus.reason === "bwrap_not_found" ||
            sandboxStatus.reason === "bwrap_userns_blocked");
    const sandboxBackendLabel =
        sandboxStatus?.backend === "seatbelt"
            ? "macOS Seatbelt"
            : sandboxStatus?.backend === "bwrap"
              ? "Linux Bubblewrap"
              : sandboxStatus?.backend === "windows-restricted"
                ? "Windows Restricted"
                : "";
    const sandboxUnavailableMessage =
        sandboxStatus?.reason === "windows_helper_missing"
            ? t("settings.sandboxUnavailableWinHelperMissing")
            : sandboxStatus?.reason === "windows_sandbox_failed"
              ? t("settings.sandboxUnavailableWinFailed")
              : sandboxStatus?.reason === "windows_unsupported"
                ? t("settings.sandboxUnavailableWindows")
                : sandboxStatus?.reason === "bwrap_not_found"
                  ? t("settings.sandboxUnavailableBwrapMissing")
                  : sandboxStatus?.reason === "bwrap_userns_blocked"
                    ? t("settings.sandboxUnavailableBwrapUserns")
                    : t("settings.sandboxUnavailableGeneric");

    const decisionOptions = classifierOptions ?? [];
    const configuredDecision = config.decisionModel;
    const hasDecisionOptions = decisionOptions.length > 0;
    const showDecisionMenu = hasDecisionOptions || configuredDecision !== undefined;
    const decisionOption =
        decisionOptions.find((o) => `${o.provider}/${o.id}` === configuredDecision) ??
        decisionOptions.find((o) => o.id === configuredDecision);
    const decisionSelection: ModelSelection | undefined = decisionOption
        ? { provider: decisionOption.provider, id: decisionOption.id }
        : configuredDecision
          ? { provider: "", id: configuredDecision }
          : undefined;
    const chainParts = [
        configuredDecision,
        global.liteModel
            ? t("settings.permissionsDecisionChainLite", { model: global.liteModel })
            : undefined,
        t("settings.permissionsDecisionChainDefault"),
    ].filter((part): part is string => Boolean(part));
    const configuredDecisionProviders = (decisionProviders ?? []).filter(
        (p) => p.configured,
    ).length;

    const [newRule, setNewRule] = useState("");
    const [ruleError, setRuleError] = useState<ClientRuleValidationError | null>(null);
    const [list, setList] = useState<"allow" | "deny">("allow");
    /** Rule text awaiting the shared confirm dialog — removal edits config. */
    const [pendingRemove, setPendingRemove] = useState<string | null>(null);
    const [activeDecisionProvider, setActiveDecisionProvider] = useState<ProviderView | null>(null);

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
                    value={permissionMode}
                    options={[
                        { value: "ask", label: t("settings.permissionsAsk"), disabled: saving },
                        { value: "auto", label: t("settings.permissionsAuto"), disabled: saving },
                        { value: "full", label: t("settings.permissionsFull"), disabled: saving },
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
                    {permissionMode === "full"
                        ? t("settings.permissionsFullDesc")
                        : permissionMode === "auto"
                          ? t("settings.permissionsAutoDesc")
                          : t("settings.permissionsAskDesc")}
                </p>
                {permissionMode === "full" && (
                    <Callout tone="warn" role="alert">
                        {sandboxFullIsolation
                            ? t("settings.permissionsFullWarn")
                            : t("settings.permissionsFullUnsandboxedWarn")}
                    </Callout>
                )}
            </SettingsSection>
            <SettingsSection
                title={t("settings.sandboxTitle")}
                action={
                    !sandboxEnabled ? (
                        <Badge tone="neutral" size="xs">
                            {t("settings.sandboxBadgeOff")}
                        </Badge>
                    ) : sandboxBasicIsolation ? (
                        <Badge tone="info" size="xs">
                            {t("settings.sandboxBadgeBasic", { backend: sandboxBackendLabel })}
                        </Badge>
                    ) : sandboxActive ? (
                        <Badge tone="ok" size="xs">
                            {t("settings.sandboxBadgeActive", { backend: sandboxBackendLabel })}
                        </Badge>
                    ) : sandboxStatus ? (
                        <Badge tone="warn" size="xs">
                            {t("settings.sandboxBadgeUnavailable")}
                        </Badge>
                    ) : undefined
                }
            >
                <SettingsRow
                    title={t("settings.sandboxEnableTitle")}
                    description={t("settings.sandboxEnableDesc")}
                    control={
                        <Switch
                            label={t("settings.sandboxEnableTitle")}
                            checked={sandboxEnabled}
                            disabled={saving}
                            onChange={(enabled) =>
                                void save({
                                    kind: "global",
                                    patch: { sandbox: { enabled } },
                                }).catch(() => {})
                            }
                        />
                    }
                />
                {sandboxEnabled && (
                    <>
                        <SettingsRow
                            title={t("settings.sandboxNetworkTitle")}
                            description={
                                sandboxBasicIsolation
                                    ? `${t("settings.sandboxNetworkDesc")} ${t("settings.sandboxBasicSubsettingHint")}`
                                    : t("settings.sandboxNetworkDesc")
                            }
                            control={
                                <SegmentedControl
                                    label={t("settings.sandboxNetworkTitle")}
                                    value={sandboxNetwork}
                                    options={[
                                        {
                                            value: "allow",
                                            label: t("settings.sandboxNetworkAllow"),
                                            disabled: saving || sandboxBasicIsolation,
                                        },
                                        {
                                            value: "deny",
                                            label: t("settings.sandboxNetworkDeny"),
                                            disabled: saving || sandboxBasicIsolation,
                                        },
                                    ]}
                                    onValueChange={(network) =>
                                        void save({
                                            kind: "global",
                                            patch: { sandbox: { network } },
                                        }).catch(() => {})
                                    }
                                />
                            }
                        />
                        <SettingsRow
                            title={t("settings.sandboxCachesTitle")}
                            description={
                                sandboxBasicIsolation
                                    ? `${t("settings.sandboxCachesDesc")} ${t("settings.sandboxBasicSubsettingHint")}`
                                    : t("settings.sandboxCachesDesc")
                            }
                            control={
                                <Switch
                                    label={t("settings.sandboxCachesTitle")}
                                    checked={sandboxAllowToolchainCaches}
                                    disabled={saving || sandboxBasicIsolation}
                                    onChange={(allowToolchainCaches) =>
                                        void save({
                                            kind: "global",
                                            patch: { sandbox: { allowToolchainCaches } },
                                        }).catch(() => {})
                                    }
                                />
                            }
                        />
                    </>
                )}
                {sandboxBasicIsolation && (
                    <Callout tone="info">{t("settings.sandboxBasicWindowsDesc")}</Callout>
                )}
                {sandboxEnabled && sandboxStatus && !sandboxStatus.available && (
                    <Callout tone="info">{sandboxUnavailableMessage}</Callout>
                )}
                {showLinuxTroubleshoot && (
                    <details className="permission-builtin">
                        <summary>{t("settings.sandboxTroubleshootTitle")}</summary>
                        <p className="settings-tab-desc">
                            {sandboxStatus?.reason === "bwrap_not_found"
                                ? t("settings.sandboxTroubleshootBwrapMissing")
                                : t("settings.sandboxTroubleshootBwrapUserns")}
                        </p>
                        {sandboxStatus?.detail && (
                            <pre className="tool-card-shell-result">{sandboxStatus.detail}</pre>
                        )}
                    </details>
                )}
            </SettingsSection>
            <SettingsSection
                title={t("settings.permissionsDecisionSectionTitle")}
                action={
                    <Badge tone="neutral" size="xs">
                        {t("settings.optionalBadge")}
                    </Badge>
                }
            >
                <Callout tone="info">{t("settings.permissionsDecisionIntro")}</Callout>
                <SettingsRow
                    title={t("settings.permissionsDecisionModelTitle")}
                    description={
                        hasDecisionOptions
                            ? t("settings.permissionsDecisionModelDesc")
                            : t("settings.permissionsDecisionModelEmptyDesc")
                    }
                    control={
                        showDecisionMenu ? (
                            <ModelMenu
                                value={decisionSelection}
                                options={decisionOptions}
                                onModelChange={(next) =>
                                    void save({
                                        kind: "global",
                                        patch: {
                                            commandPermissionsEdit: {
                                                decisionModel: `${next.provider}/${next.id}`,
                                            },
                                        },
                                    }).catch(() => {})
                                }
                                onClear={() =>
                                    void save({
                                        kind: "global",
                                        patch: {
                                            commandPermissionsEdit: { decisionModel: null },
                                        },
                                    }).catch(() => {})
                                }
                                clearLabel={t("settings.permissionsDecisionModelDefault")}
                                disabled={saving}
                                onOpen={onRefreshModels}
                                placement="down"
                            />
                        ) : (
                            <Badge tone="neutral">
                                {t("settings.permissionsDecisionModelDefault")}
                            </Badge>
                        )
                    }
                />
                <p className="permission-decision-chain">
                    {t("settings.permissionsDecisionChain", { chain: chainParts.join(" → ") })}
                    {permissionMode !== "auto" &&
                        ` · ${t("settings.permissionsDecisionInactiveHint")}`}
                </p>
                {decisionProviders && decisionProviders.length > 0 && (
                    <details className="permission-builtin permission-decision-providers">
                        <summary className="permission-decision-providers__summary">
                            <span>{t("settings.decisionProvidersToggle")}</span>
                            <Badge tone="neutral" size="xs">
                                {t("settings.decisionProvidersCount", {
                                    configured: configuredDecisionProviders,
                                    total: decisionProviders.length,
                                })}
                            </Badge>
                        </summary>
                        <p className="settings-tab-desc">{t("settings.decisionProvidersDesc")}</p>
                        <div className="provider-grid">
                            {decisionProviders.map((provider) => (
                                <ProviderCard
                                    key={provider.id}
                                    icon={
                                        <ProviderIcon
                                            providerId={provider.id}
                                            name={provider.name}
                                        />
                                    }
                                    name={provider.name}
                                    configured={provider.configured}
                                    disabled={saving}
                                    ariaLabel={`${provider.name} — ${
                                        provider.configured
                                            ? t("settings.providerConfigured")
                                            : t("settings.providerNotConfigured")
                                    }`}
                                    onClick={() => setActiveDecisionProvider(provider)}
                                    meta={
                                        <>
                                            <span className="provider-card__count">
                                                {t("settings.decisionProviderModelCount", {
                                                    count: provider.classifierModels?.length ?? 0,
                                                })}
                                            </span>
                                            <Badge tone="neutral" size="xs">
                                                {provider.models.length === 0
                                                    ? t("settings.decisionProviderDedicated")
                                                    : t("settings.decisionProviderSharedKey")}
                                            </Badge>
                                        </>
                                    }
                                />
                            ))}
                        </div>
                    </details>
                )}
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
            {activeDecisionProvider !== null && (
                <DecisionProviderModal
                    provider={activeDecisionProvider}
                    mask={global.apiKeys?.[activeDecisionProvider.id]?.mask}
                    currentDecisionModel={configuredDecision}
                    saving={saving}
                    saveError={error}
                    onSave={async (apiKey, selectDecisionModel) => {
                        const patch: GlobalConfigPatch = {};
                        if (apiKey) patch.apiKeys = { [activeDecisionProvider.id]: apiKey };
                        if (selectDecisionModel) {
                            patch.commandPermissionsEdit = { decisionModel: selectDecisionModel };
                        }
                        try {
                            if (Object.keys(patch).length > 0) {
                                await save({ kind: "global", patch });
                                onRefreshModels?.();
                            }
                            setActiveDecisionProvider(null);
                        } catch {
                            // Keep modal open on failure so saveError stays visible without an unhandled rejection.
                        }
                    }}
                    onClose={() => setActiveDecisionProvider(null)}
                />
            )}
        </section>
    );
}
