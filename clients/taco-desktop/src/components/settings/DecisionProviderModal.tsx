import type { ProviderView } from "@taco-ai/protocol";
import { useState } from "react";
import { useT } from "../../i18n/useI18n.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { FormField } from "../ui/FormField.tsx";
import { Modal } from "../ui/Modal.tsx";
import { SecretInput } from "../ui/SecretInput.tsx";

export interface DecisionProviderModalProps {
    provider: ProviderView;
    mask?: string;
    currentDecisionModel?: string;
    saving: boolean;
    saveError?: string | null;
    onSave: (apiKey: string | undefined, selectDecisionModel?: string) => Promise<void>;
    onClose: () => void;
}

const MAX_SHOWN_MODELS = 6;

/** Compact modal to configure a decision provider's API key and optionally activate its model. */
export function DecisionProviderModal({
    provider,
    mask,
    currentDecisionModel,
    saving,
    saveError,
    onSave,
    onClose,
}: DecisionProviderModalProps) {
    const { t } = useT();
    const [keyInput, setKeyInput] = useState("");
    const trimmedKey = keyInput.trim();
    const classifierModels = provider.classifierModels ?? [];
    const shownModels = classifierModels.slice(0, MAX_SHOWN_MODELS);
    const remainingCount = classifierModels.length - shownModels.length;
    const [selectedModelId, setSelectedModelId] = useState<string>(() => {
        const active = shownModels.find((m) => `${m.provider}/${m.id}` === currentDecisionModel);
        return active?.id ?? shownModels[0]?.id ?? "";
    });
    const selectedModel = shownModels.find((m) => m.id === selectedModelId) ?? classifierModels[0];
    const selectedModelRef = selectedModel
        ? `${selectedModel.provider}/${selectedModel.id}`
        : undefined;
    const selectedModelName = selectedModel?.name ?? selectedModel?.id ?? "";
    const canActivateSelected =
        selectedModelRef !== undefined &&
        currentDecisionModel !== selectedModelRef &&
        (trimmedKey.length > 0 || provider.configured);

    const actions = (
        <>
            <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>
                {t("settings.providerCancel")}
            </Button>
            {trimmedKey.length > 0 && (
                <Button
                    type="button"
                    variant={canActivateSelected ? "ghost" : "primary"}
                    disabled={saving}
                    onClick={() => void onSave(trimmedKey)}
                >
                    {t("settings.decisionProviderSaveKey")}
                </Button>
            )}
            {canActivateSelected && selectedModelRef && (
                <Button
                    type="button"
                    variant="primary"
                    disabled={saving}
                    onClick={() => void onSave(trimmedKey || undefined, selectedModelRef)}
                >
                    {trimmedKey.length > 0
                        ? t("settings.decisionProviderSaveAndUse", { model: selectedModelName })
                        : t("settings.decisionProviderUseModel", { model: selectedModelName })}
                </Button>
            )}
        </>
    );

    return (
        <Modal
            open
            layer="nested"
            size="sm"
            showClose
            dismissible={!saving}
            onClose={onClose}
            title={provider.name}
            description={t("settings.decisionProviderModalDesc")}
            actions={actions}
        >
            {provider.models.length > 0 && (
                <Callout tone="neutral">{t("settings.decisionProviderSharedKeyNotice")}</Callout>
            )}
            <FormField
                label={t("settings.providerDetailKey")}
                hint={
                    [mask ? t("settings.providerDetailKeepKey") : undefined, provider.baseUrl]
                        .filter(Boolean)
                        .join(" · ") || undefined
                }
            >
                <SecretInput
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    placeholder={mask ?? t("settings.providerKeyPlaceholder")}
                    autoComplete="off"
                    disabled={saving}
                    revealLabel={t("settings.providerDetailReveal")}
                    hideLabel={t("settings.providerDetailHide")}
                />
            </FormField>
            {classifierModels.length > 0 && (
                <FormField
                    label={t("settings.decisionProviderModelsLabel")}
                    hint={
                        remainingCount > 0
                            ? t("settings.decisionProviderMoreModelsHint", {
                                  count: remainingCount,
                              })
                            : undefined
                    }
                    group
                >
                    <div className="decision-provider-models">
                        {shownModels.map((m) => {
                            const isSelected = m.id === selectedModel?.id;
                            return (
                                <button
                                    key={m.id}
                                    type="button"
                                    className="decision-provider-model-chip"
                                    aria-pressed={isSelected}
                                    disabled={saving}
                                    onClick={() => setSelectedModelId(m.id)}
                                >
                                    {m.name ?? m.id}
                                </button>
                            );
                        })}
                        {remainingCount > 0 && (
                            <Badge tone="neutral" size="xs">{`+${remainingCount}`}</Badge>
                        )}
                    </div>
                </FormField>
            )}
            {saveError && (
                <Callout tone="warn" role="alert">
                    {saveError}
                </Callout>
            )}
        </Modal>
    );
}
