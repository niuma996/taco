/**
 * AboutBlock — the app's identity, its background-service state, and the
 * update check.
 *
 * This is the only place the Taco logo appears in the application (DESIGN.md
 * `about-block`): logo, app name, version, live service state and the
 * "check for updates" action, in one flat tonal block at the top of the
 * merged debug-and-updates page.
 */
import taco from "../../assets/taco.png";
import type { SidecarStatus } from "../../hooks/useSidecarStatus.ts";
import { useT } from "../../i18n/useI18n.ts";
import { Button } from "../ui/Button.tsx";
import { StatusDot, type StatusTone } from "../ui/StatusDot.tsx";

export type AboutStatusTone = "ok" | "accent" | "danger" | "muted";

export interface AboutBlockProps {
    /** Current app version; null when the platform cannot report one. */
    version: string | null;
    /** Live state of the background service. */
    sidecarStatus: SidecarStatus;
    /** True while an update check is in flight. */
    checking: boolean;
    /** Triggers a fresh update check. */
    onCheck: () => void;
    /** Update status line shown under the block. */
    statusText: string;
    /** Tone of the status line. */
    statusTone: AboutStatusTone;
}

const SIDECAR_TONE: Record<SidecarStatus, StatusTone> = {
    checking: "pending",
    running: "ok",
    stopped: "bad",
};

export function AboutBlock(props: AboutBlockProps) {
    const { t } = useT();
    const sidecarLabel =
        props.sidecarStatus === "running"
            ? t("settings.about.sidecarRunning")
            : props.sidecarStatus === "stopped"
              ? t("settings.about.sidecarStopped")
              : t("settings.about.sidecarChecking");

    return (
        <section className="about-block">
            <img src={taco} alt="" className="about-block__logo" />
            <div className="about-block__identity">
                <span className="about-block__name">{t("settings.about.appName")}</span>
                <span className="about-block__version" title={t("settings.about.version")}>
                    {props.version ? `v${props.version}` : "—"}
                </span>
            </div>
            <StatusDot tone={SIDECAR_TONE[props.sidecarStatus]} className="about-block__sidecar">
                {sidecarLabel}
            </StatusDot>
            <Button className="about-block__check" loading={props.checking} onClick={props.onCheck}>
                {props.checking
                    ? t("settings.updates.statusChecking")
                    : t("settings.about.checkUpdate")}
            </Button>
            <p className="about-block__status" data-tone={props.statusTone}>
                {props.statusText}
            </p>
        </section>
    );
}
