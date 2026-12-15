/**
 * useSidecarStatus — is the background service answering right now?
 *
 * The AboutBlock reports a live state, not a remembered one: a probe asks the
 * sidecar for its settings, and a rejected probe *is* the answer ("not
 * running"). The probe re-runs when the window regains focus, because the
 * daemon can die while the window stays open.
 */
import { useCallback, useEffect, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";

export type SidecarStatus = "checking" | "running" | "stopped";

export function useSidecarStatus(client: TacoClient): SidecarStatus {
    const [status, setStatus] = useState<SidecarStatus>("checking");

    const probe = useCallback(async () => {
        try {
            await client.settingsGet();
            setStatus("running");
        } catch {
            setStatus("stopped");
        }
    }, [client]);

    useEffect(() => {
        void probe();
        const onFocus = () => void probe();
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, [probe]);

    return status;
}
