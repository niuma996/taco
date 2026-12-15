/**
 * ScopeNatureBanner — honest scope-nature callout rendered on Group 2
 * (Extensions & Entities) and Group 3 (Global Preferences) pages inside
 * ConfigModal instead of faking a three-state selector.
 */

import { useT } from "../../i18n/useI18n";
import { Callout } from "../ui/Callout";

export interface ScopeNatureBannerProps {
    group: 2 | 3;
}

export function ScopeNatureBanner({ group }: ScopeNatureBannerProps) {
    const { t } = useT();
    const isEntities = group === 2;

    return (
        <Callout tone={isEntities ? "info" : "neutral"} className="scope-nature-banner">
            <div className="scope-nature-banner__title">
                {t(
                    isEntities
                        ? "configModal.natureEntitiesTitle"
                        : "configModal.natureGlobalTitle",
                )}
            </div>
            <div className="scope-nature-banner__desc">
                {t(isEntities ? "configModal.natureEntitiesDesc" : "configModal.natureGlobalDesc")}
            </div>
        </Callout>
    );
}
