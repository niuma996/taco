/**
 * Saves sidecar global config (settingsWrite + local cache refresh from RPC result) or local client prefs by discriminated union; exposes saving/error state (clears after 4s).
 * Failure: save() re-throws so callers only run follow-ups (UI update/restart) on success (old swallow caused false restart on failed disk write).
 * Concurrency: saves serialized on a pending-promise chain so concurrent save() calls never run parallel RPCs.
 */

import type { GlobalConfigPatch } from "@taco-ai/protocol";
import { useCallback, useRef, useState } from "react";
import type { TacoClientSettingsShape } from "../../lib/clientSettings.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import { applyGlobalConfig, writeClientSettings } from "../../lib/globalConfig.ts";

type SavePatchInput =
    | { kind: "global"; patch: GlobalConfigPatch }
    | { kind: "client"; patch: Partial<TacoClientSettingsShape> };

export interface SaveConfigPatchApi {
    save: (input: SavePatchInput) => Promise<void>;
    saving: boolean;
    error: string | null;
}

const ERROR_TIMEOUT_MS = 4000;

export function useSaveConfigPatch(client: TacoClient): SaveConfigPatchApi {
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Pending-promise chain serialises saves. Errors must not break the chain
    // so a failed save doesn't poison the next attempt; we drop the failure
    // from the chain by `.then(undefined, () => undefined)` below.
    const pendingRef = useRef<Promise<void>>(Promise.resolve());
    // Single active error-clear timer — a stale timer firing after a fresh
    // save would clear a new error, so each new failure supersedes the
    // previous timer.
    const errorTimerRef = useRef<number | undefined>(undefined);

    const run = useCallback(
        (next: SavePatchInput): Promise<void> => {
            const work = async (): Promise<void> => {
                setSaving(true);
                setError(null);
                if (errorTimerRef.current !== undefined) {
                    window.clearTimeout(errorTimerRef.current);
                    errorTimerRef.current = undefined;
                }
                try {
                    if (next.kind === "global") {
                        const result = await client.settingsWrite({ global: next.patch });
                        applyGlobalConfig(result.global);
                    } else {
                        await writeClientSettings(next.patch);
                    }
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    setError(msg);
                    if (errorTimerRef.current !== undefined) {
                        window.clearTimeout(errorTimerRef.current);
                    }
                    errorTimerRef.current = window.setTimeout(() => {
                        setError(null);
                        errorTimerRef.current = undefined;
                    }, ERROR_TIMEOUT_MS);
                    // Rethrow so the caller can gate its UI / restart on
                    // success — see McpSection.handleSave.
                    throw e instanceof Error ? e : new Error(msg);
                } finally {
                    setSaving(false);
                }
            };
            // Errors must not break the chain so subsequent calls still execute.
            const next$ = pendingRef.current.then(
                () => work(),
                () => work(),
            );
            pendingRef.current = next$.then(
                () => undefined,
                () => undefined,
            );
            return next$;
        },
        [client],
    );

    return { save: run, saving, error };
}
