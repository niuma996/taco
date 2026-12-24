/**
 * ProviderSection — provider cards for the Model tab. Every provider (built-in
 * or custom) renders as one clickable card: name + status dot, then a meta
 * line (customs show a short protocol badge, all show the model count).
 * Clicking a card opens the shared ProviderDetailModal, which holds the API
 * key, custom-only fields, and the model list in one panel.
 *
 * Shared catalog invalidation updates every provider/model reader after a save.
 */

import type {
    CustomModelEntry,
    CustomProviderConfig,
    GlobalConfigPatch,
    ProviderView,
    WorkspaceId,
} from "@taco-ai/protocol";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useGlobalConfig } from "../../hooks/primitives/useGlobalConfig.ts";
import { useSaveConfigPatch } from "../../hooks/primitives/useSaveConfigPatch.ts";
import { useProviders } from "../../hooks/useProviders.ts";
import { useT } from "../../i18n/useI18n.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import { getGlobalConfig } from "../../lib/globalConfig.ts";
import { invalidateCatalogQueries } from "../../lib/queries/queryClient";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { ProviderCard } from "../ui/ProviderCard.tsx";
import { SettingsSection } from "../ui/SettingsSection";
import { ProviderDetailModal } from "./ProviderDetailModal.tsx";
import { ProviderIcon } from "./ProviderIcon.tsx";

function isClassifierOnlyProvider(provider: ProviderView): boolean {
    return (
        !provider.custom &&
        provider.models.length === 0 &&
        (provider.classifierModels?.length ?? 0) > 0
    );
}

export interface ProviderSectionProps {
    client: TacoClient;
    /** Current workspace — providers.list requires it; not rendered until a workspace is ensured. */
    workspace: WorkspaceId | null;
}

type Detail =
    | { kind: "builtin"; provider: ProviderView }
    | { kind: "custom"; provider: ProviderView; cfg: CustomProviderConfig }
    | { kind: "add" }
    | null;

export function ProviderSection(props: ProviderSectionProps) {
    const { t } = useT();
    const queryClient = useQueryClient();
    const { providers } = useProviders(props.client, props.workspace);
    const { save, saving, error } = useSaveConfigPatch(props.client);
    const globalState = useGlobalConfig();
    const [detail, setDetail] = useState<Detail>(null);

    // Masked key for a provider — the sidecar view already masks
    // (`sk-ant-…AbCd`), so plaintext never reaches the client. Writes land in
    // `apiKeys[id]`.
    const maskFor = (id: string): string | undefined => globalState.global.apiKeys?.[id]?.mask;
    /** Full customProviders list — read from globalConfig (needed for settings.write patch). */
    const [customProviders, setCustomProviders] = useState<CustomProviderConfig[]>(
        () => getGlobalConfig().global.customProviders ?? [],
    );

    // Sync local cache after globalConfig changes. Depends on globalState
    // (NOT providers): the builtin list is the same and the relevant edit is
    // a custom provider add/delete/edit, which only moves globalState.
    useEffect(() => {
        setCustomProviders(globalState.global.customProviders ?? []);
    }, [globalState.global]);

    if (!props.workspace) return null;
    const workspace = props.workspace;

    const saveBuiltin = async (
        providerId: string,
        apiKey: string | null | undefined,
        extras: CustomModelEntry[],
        hidden: string[],
    ): Promise<void> => {
        const patch: {
            apiKeys?: Record<string, string>;
            providerExtraModels?: Record<string, CustomModelEntry[]>;
            providerHiddenModels?: Record<string, string[]>;
        } = {};
        // undefined = keep current key; null = clear (sent as "" for server-side removal).
        if (apiKey !== undefined) patch.apiKeys = { [providerId]: apiKey ?? "" };
        // Both maps are whole-object replaces on the server. Merge this
        // provider's entry into the current map, dropping the key when its
        // list empties (the validator rejects empty arrays). Extras and hides
        // travel in one write so the registry applies them together.
        const extrasNow = { ...(getGlobalConfig().global.providerExtraModels ?? {}) };
        if (extras.length > 0) extrasNow[providerId] = extras;
        else delete extrasNow[providerId];
        const hiddenNow = { ...(getGlobalConfig().global.providerHiddenModels ?? {}) };
        if (hidden.length > 0) hiddenNow[providerId] = hidden;
        else delete hiddenNow[providerId];
        const currentExtras = getGlobalConfig().global.providerExtraModels ?? {};
        const currentHidden = getGlobalConfig().global.providerHiddenModels ?? {};
        if (JSON.stringify(extrasNow) !== JSON.stringify(currentExtras)) {
            patch.providerExtraModels = extrasNow;
        }
        if (JSON.stringify(hiddenNow) !== JSON.stringify(currentHidden)) {
            patch.providerHiddenModels = hiddenNow;
        }
        if (Object.keys(patch).length === 0) return;
        await save({ kind: "global", patch });
        await invalidateCatalogQueries(queryClient, props.client);
    };

    const saveCustom = async (cfg: CustomProviderConfig, apiKey: string): Promise<void> => {
        // Read from getGlobalConfig() — the useState closure can go stale between
        // two rapid submits, and the server is always authoritative.
        const current = getGlobalConfig().global.customProviders ?? [];
        const next = current.some((c) => c.id === cfg.id)
            ? current.map((c) => (c.id === cfg.id ? cfg : c))
            : [...current, cfg];
        const patch: {
            customProviders: CustomProviderConfig[];
            apiKeys?: Record<string, string>;
        } = { customProviders: next };
        if (apiKey) patch.apiKeys = { [cfg.id]: apiKey };
        await save({ kind: "global", patch });
        await invalidateCatalogQueries(queryClient, props.client);
    };

    const deleteCustom = async (id: string): Promise<void> => {
        const current = getGlobalConfig().global.customProviders ?? [];
        const rest = current.filter((c) => c.id !== id);
        const patch: GlobalConfigPatch = {
            customProviders: rest,
            apiKeys: { [id]: "" },
        };
        // A defaultProvider naming a deleted provider resolves to nothing —
        // every later session.create fails with "no model configured", and no
        // catalog entry can ever bring that id back. Drop the stale qualifier
        // and keep defaultModel: the lookup then falls back to a cross-provider
        // search by id, which succeeds when the user added that model elsewhere
        // (the usual reason they delete a relay in favour of a built-in).
        // `null`, not `undefined`: the patch crosses a JSON-RPC frame, and
        // JSON.stringify drops an undefined-valued key — the clear would
        // silently no-op. `saveGlobalConfig` treats null as clear.
        if (getGlobalConfig().global.defaultProvider === id) {
            patch.defaultProvider = null;
        }
        await save({ kind: "global", patch });
        await invalidateCatalogQueries(queryClient, props.client);
    };

    const chatProviders = providers.filter((p) => !isClassifierOnlyProvider(p));

    return (
        <SettingsSection
            title={t("settings.providersTitle")}
            action={
                <Button type="button" disabled={saving} onClick={() => setDetail({ kind: "add" })}>
                    {t("settings.customProviderAddBtn")}
                </Button>
            }
        >
            <p className="settings-tab-desc">{t("settings.providersDesc")}</p>
            <div className="provider-grid">
                {chatProviders.map((p) => {
                    const cfg = p.custom
                        ? (customProviders.find((c) => c.id === p.id) ?? {
                              id: p.id,
                              name: p.name,
                              api: "chatcomplete" as const,
                              baseUrl: "",
                              models: [],
                          })
                        : undefined;
                    return (
                        <ProviderCard
                            key={p.id}
                            icon={<ProviderIcon providerId={p.id} name={p.name} />}
                            name={p.name}
                            configured={p.configured}
                            disabled={saving}
                            ariaLabel={`${p.name} — ${
                                p.configured
                                    ? t("settings.providerConfigured")
                                    : t("settings.providerNotConfigured")
                            }`}
                            onClick={() =>
                                setDetail(
                                    p.custom && cfg
                                        ? { kind: "custom", provider: p, cfg }
                                        : { kind: "builtin", provider: p },
                                )
                            }
                            meta={
                                <>
                                    <span className="provider-card__count">
                                        {t("settings.providerModelCount", {
                                            // Hidden statics ride along in the view for restore,
                                            // but they are not selectable — don't count them.
                                            count: p.models.filter((m) => m.origin !== "hidden")
                                                .length,
                                        })}
                                    </span>
                                    {p.custom && cfg && (
                                        <Badge tone="neutral" size="xs">
                                            {t("settings.customBadge")} ·{" "}
                                            {t(`settings.providerApiShort_${cfg.api}`)}
                                        </Badge>
                                    )}
                                </>
                            }
                        />
                    );
                })}
            </div>
            {detail !== null && (
                <ProviderDetailModal
                    client={props.client}
                    workspace={workspace}
                    provider={detail.kind === "add" ? undefined : detail.provider}
                    cfg={detail.kind === "custom" ? detail.cfg : undefined}
                    existingIds={customProviders.map((c) => c.id)}
                    mask={detail.kind === "add" ? undefined : maskFor(detail.provider.id)}
                    defaultProvider={globalState.global.defaultProvider}
                    saving={saving}
                    saveError={error}
                    onSaveBuiltin={
                        detail.kind === "builtin"
                            ? async (apiKey, extras, hidden) => {
                                  await saveBuiltin(detail.provider.id, apiKey, extras, hidden);
                                  setDetail(null);
                              }
                            : undefined
                    }
                    onSaveCustom={
                        detail.kind !== "builtin"
                            ? async (cfg, apiKey) => {
                                  await saveCustom(cfg, apiKey);
                                  setDetail(null);
                              }
                            : undefined
                    }
                    onDeleteCustom={
                        detail.kind === "custom"
                            ? async () => {
                                  await deleteCustom(detail.cfg.id);
                                  setDetail(null);
                              }
                            : undefined
                    }
                    onClose={() => setDetail(null)}
                />
            )}
            {detail === null && error && (
                <Callout tone="warn" role="alert">
                    {error}
                </Callout>
            )}
        </SettingsSection>
    );
}
