import type { LayerRef } from "@taco-ai/protocol";
import { useT } from "../../i18n/useI18n";
import { Badge } from "../ui/Badge";

/**
 * The badge that names where a catalog entry comes from.
 *
 * A compatibility import belongs to no configuration layer, so it carries its
 * own label rather than borrowing the name of the layer it sits next to.
 */
export function CatalogLayerBadge({ layer }: { layer?: LayerRef }) {
    const { t } = useT();
    if (!layer) {
        return (
            <Badge tone="neutral" size="xs" title={t("configScope.compatHint")}>
                {t("configScope.compat")}
            </Badge>
        );
    }
    if (layer.layer === "builtin") return null;
    return (
        <Badge tone={layer.layer === "associated" ? "inherit" : "accent"} size="xs">
            {t(`configScope.${layer.layer}`)}
        </Badge>
    );
}
