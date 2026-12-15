import type { LayerRef, ShadowedBy } from "@taco-ai/protocol";
import { useT } from "../../i18n/useI18n";
import { Badge } from "../ui/Badge";

interface ShadowedBadgeProps {
    shadowedBy?: ShadowedBy;
}

export function ShadowedBadge({ shadowedBy }: ShadowedBadgeProps) {
    const { t } = useT();
    return (
        <Badge
            tone="warn"
            size="xs"
            title={
                shadowedBy
                    ? t("configModal.shadowedByHint", {
                          layer: t(`configScope.${shadowedBy.layer}`),
                      })
                    : undefined
            }
        >
            {t("configModal.shadowedBadge")}
        </Badge>
    );
}

interface CatalogDetailMetadataProps {
    layer?: LayerRef;
    filePath?: string;
    shadowedBy?: ShadowedBy;
}

export function CatalogDetailMetadata({ layer, filePath, shadowedBy }: CatalogDetailMetadataProps) {
    const { t } = useT();
    return (
        <dl className="ui-detail-kv">
            <dt className="ui-detail-kv__key">{t("configModal.detailSource")}</dt>
            <dd className="ui-detail-kv__val">
                {layer ? (
                    <>
                        <span>{t(`configScope.${layer.layer}`)}</span>
                        {layer.layer === "associated" && <span>{layer.associatedDir}</span>}
                    </>
                ) : (
                    <span title={t("configScope.compatHint")}>{t("configScope.compat")}</span>
                )}
            </dd>
            {filePath && (
                <>
                    <dt className="ui-detail-kv__key">{t("activity.contentPathLabel")}</dt>
                    <dd className="ui-detail-kv__val">
                        <code>{filePath}</code>
                    </dd>
                </>
            )}
            {shadowedBy && (
                <>
                    <dt className="ui-detail-kv__key">{t("configModal.shadowedSource")}</dt>
                    <dd className="ui-detail-kv__val">
                        <span>
                            {t(`configScope.${shadowedBy.layer}`)}
                            {shadowedBy.associatedDir ? ` · ${shadowedBy.associatedDir}` : ""}
                        </span>
                        {shadowedBy.filePath && <code>{shadowedBy.filePath}</code>}
                    </dd>
                </>
            )}
        </dl>
    );
}
