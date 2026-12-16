import type { CommandPermissionMode } from "@taco-ai/protocol";
import { useState } from "react";
import { useGlobalConfig } from "../hooks/primitives/useGlobalConfig";
import { useSaveConfigPatch } from "../hooks/primitives/useSaveConfigPatch";
import { useT } from "../i18n/useI18n";
import type { TacoClient } from "../lib/clients/tacoClient";
import { normalizePermissionMode } from "../lib/commandPermissionRuleClient";
import { Select } from "./ui/Select";

/** Changes the shared shell approval mode from the composer. */
export function CommandPermissionModeSelector({ client }: { client: TacoClient }) {
    const { global, loaded } = useGlobalConfig();
    const { save, saving, error } = useSaveConfigPatch(client);
    const { t } = useT();
    const [reading, setReading] = useState(false);
    const [readError, setReadError] = useState<string | null>(null);
    const config = global.commandPermissions;
    const mode: CommandPermissionMode = normalizePermissionMode(config?.mode);

    async function changeMode(next: CommandPermissionMode) {
        setReading(true);
        setReadError(null);
        try {
            await save({
                kind: "global",
                patch: {
                    commandPermissionsEdit: { mode: next },
                },
            });
        } catch (failure) {
            setReadError(failure instanceof Error ? failure.message : String(failure));
        } finally {
            setReading(false);
        }
    }

    return (
        <div className="input-permission-mode" title={t("input.commandPermissionModeHint")}>
            <Select
                value={mode}
                variant="menu"
                disabled={!loaded || saving || reading}
                label={t("settings.permissionsMode")}
                options={[
                    { value: "ask", label: t("settings.permissionsAsk") },
                    { value: "auto", label: t("settings.permissionsAuto") },
                    { value: "full", label: t("settings.permissionsFull") },
                ]}
                onValueChange={(next) => {
                    if (next !== "ask" && next !== "auto" && next !== "full") return;
                    void changeMode(next);
                }}
            />
            {(readError || error) && (
                <span className="permission-error" role="alert">
                    {readError || error}
                </span>
            )}
        </div>
    );
}
