import { asWorkspaceId } from "@taco-ai/protocol";
import { Fragment, useCallback, useMemo, useState } from "react";
import { useProviders } from "../../hooks/useProviders.js";
import type { UseWorkspacesApi } from "../../hooks/useWorkspaces.js";
import { useT } from "../../i18n/useI18n.js";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import { type OnboardingStatus, writeDesktopConfig } from "../../lib/desktopConfig.js";
import type { ModelSelection } from "../settings/ModelPicker.js";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Modal } from "../ui/Modal.tsx";
import { DoneStep } from "./DoneStep.js";
import { ModelStep } from "./ModelStep.js";
import { ProviderStep } from "./ProviderStep.js";
import { WelcomeStep } from "./WelcomeStep.js";
import { WorkspaceStep } from "./WorkspaceStep.js";

export interface OnboardingModalProps {
    client: TacoClient;
    wsApi: UseWorkspacesApi;
    defaultCwd: string;
    onComplete: (status: OnboardingStatus) => void;
}

type Step = "welcome" | "workspace" | "provider" | "model" | "done";

const STEP_SEQUENCE: ReadonlyArray<Exclude<Step, "done">> = [
    "welcome",
    "workspace",
    "provider",
    "model",
];

export function OnboardingModal(props: OnboardingModalProps) {
    const { t } = useT();
    const [step, setStep] = useState<Step>("welcome");
    const [workspaceCwd, setWorkspaceCwd] = useState<string>(props.defaultCwd);
    const [providerConfigured, setProviderConfigured] = useState(false);
    const [selectedModel, setSelectedModel] = useState<ModelSelection | undefined>(undefined);
    // Disables footer Next + workspace step's "Use default" while openWorkspace is in flight.
    const [goingNext, setGoingNext] = useState(false);
    const [modelSaving, setModelSaving] = useState(false);
    // Newest workspace-open failure from useWorkspaces.notifications, filtered by kind so unrelated RPC errors never show as directory-open failures.
    // Rendered in-modal because toasts (z-index 2000) and the notification bell sit behind the onboarding scrim.
    const openFailure = props.wsApi.notifications.find((n) => n.kind === "workspace-open");
    const openError = openFailure?.text;
    // `asWorkspaceId` throws on an empty string, so brand once here rather than
    // at each use site: a bare call inside the JSX below would take down the
    // whole modal via the error boundary if `defaultCwd` never resolved (the
    // Tauri default-dir call can fail, and this overlay is gated on "settled",
    // not on a non-empty cwd). Null means "no workspace chosen yet" and every
    // consumer already handles it.
    const workspace = workspaceCwd ? asWorkspaceId(workspaceCwd) : null;
    // Live provider list — drives both the Next gate (≥1 configured) and the Done
    // summary's real count. Fetched against `workspaceCwd`; only enabled from the
    // provider step onward so welcome/workspace don't trigger a fetch against the
    // default-cwd placeholder that the sidecar hasn't ensured yet.
    const { providers } = useProviders(
        props.client,
        workspace,
        step === "provider" || step === "model" || step === "done",
    );
    const configuredProviderCount = useMemo(
        () => providers.filter((p) => p.configured).length,
        [providers],
    );
    // Stable identity so ProviderStep's "at least one configured" effect doesn't re-fire
    // every render of this parent (which would otherwise call setProviderConfigured(true)
    // repeatedly — a no-op for the value but wasted work and a lint smell).
    const handleProviderConfigured = useCallback(() => setProviderConfigured(true), []);

    const markStatus = (status: OnboardingStatus) => {
        // Spec: write failure is non-fatal — log and still let the user into the app
        // (next launch the wizard reappears, which is the safer default than hard-locking).
        writeDesktopConfig({ onboarding: status }).catch((e: unknown) => {
            console.error("[taco] writeDesktopConfig failed", e);
        });
        props.onComplete(status);
    };

    const skip = () => markStatus({ status: "skipped", skippedAt: new Date().toISOString() });

    const finish = () => markStatus({ status: "completed", completedAt: new Date().toISOString() });

    // Opens cwd and advances to provider step only on success; cwd passed explicitly to avoid stale workspaceCwd closure after setWorkspaceCwd.
    // openWorkspace resolves boolean (never rejects, so no .catch): false stays on step with modal banner (fed by its pushNotification({kind:'workspace-open'}) via wsApi), true advances.
    // No fallback error string here: a computed fallback previously overwrote the real RPC message with a misleading banner.
    const openWorkspaceAndAdvance = useCallback(
        (cwd: string) => {
            if (goingNext) return;
            setGoingNext(true);
            // Retire just the banner this modal is showing. `clearNotifications`
            // would also drop every unrelated message the user has not opened
            // the bell to read yet.
            if (openFailure) props.wsApi.dismissNotification(openFailure.id);
            void props.wsApi.openWorkspace(cwd).then((ok) => {
                setGoingNext(false);
                if (ok) setStep("provider");
            });
        },
        [goingNext, openFailure, props.wsApi],
    );

    const goNext = () => {
        switch (step) {
            case "welcome":
                setStep("workspace");
                break;
            case "workspace":
                openWorkspaceAndAdvance(workspaceCwd);
                break;
            case "provider":
                if (providerConfigured) setStep("model");
                break;
            case "model":
                // ModelStep gates its selection on the shared configured-provider catalog.
                if (selectedModel && !modelSaving) setStep("done");
                break;
            case "done":
                break;
        }
    };

    const goBack = () => {
        switch (step) {
            case "workspace":
                setStep("welcome");
                break;
            case "provider":
                setStep("workspace");
                break;
            case "model":
                setStep("provider");
                break;
            case "done":
                setStep("model");
                break;
            default:
                break;
        }
    };

    const canGoNext =
        step === "welcome" ||
        step === "workspace" ||
        (step === "provider" && providerConfigured) ||
        (step === "model" && selectedModel && !modelSaving);

    const canGoBack = step !== "welcome" && step !== "done";

    const stepIndex = STEP_SEQUENCE.indexOf(step as Exclude<Step, "done">);

    return (
        <Modal
            open
            // Escape and scrim clicks stay inert: the wizard's only exits are the
            // explicit Skip and finish actions, which record the onboarding status.
            dismissible={false}
            onClose={skip}
            bare
            title={t("onboarding.dialogLabel")}
            className="onboarding-modal"
        >
            <div className="onboarding-header">
                <div className="onboarding-steps">
                    {STEP_SEQUENCE.map((s, i, arr) => (
                        <Fragment key={s}>
                            <span className={`step${step === s ? " is-current" : ""}`}>
                                <span className="step-num">{i + 1}</span>
                                {t(`onboarding.step${s[0].toUpperCase()}${s.slice(1)}`)}
                            </span>
                            {i < arr.length - 1 && <span className="step-sep">·</span>}
                        </Fragment>
                    ))}
                </div>
                <Button variant="ghost" onClick={skip}>
                    {t("onboarding.skipOnboarding")}
                </Button>
            </div>

            <div className="onboarding-body" key={step}>
                {step === "welcome" && <WelcomeStep onStart={() => setStep("workspace")} />}
                {step === "workspace" && (
                    <WorkspaceStep
                        // Parent-owned cwd so leaving and returning to
                        // the step shows whatever the user last picked
                        // (or the system default if they haven't picked
                        // anything). Without this, WorkspaceStep's
                        // local `cwd` re-initialises from
                        // `props.defaultCwd` on remount and the input
                        // jumps back to the system default.
                        defaultCwd={workspaceCwd || props.defaultCwd}
                        onChange={(cwd) => {
                            // Sync only — footer Next is the commit point.
                            setWorkspaceCwd(cwd);
                        }}
                    />
                )}
                {openError && step === "workspace" && <Callout tone="danger">{openError}</Callout>}
                {/* Both steps query the sidecar per workspace, so neither
                    can render without one. `goNext` only leaves the
                    workspace step once `openWorkspace` succeeded, so this
                    is a guard against an unreachable state rather than a
                    visible branch. */}
                {step === "provider" && workspace && (
                    <ProviderStep
                        client={props.client}
                        workspace={workspace}
                        onConfigured={handleProviderConfigured}
                    />
                )}
                {step === "model" && workspace && (
                    <ModelStep
                        client={props.client}
                        workspace={workspace}
                        onSelect={setSelectedModel}
                        onSavingChange={setModelSaving}
                    />
                )}
                {step === "done" && (
                    <DoneStep
                        workspace={workspaceCwd}
                        providerCount={configuredProviderCount}
                        model={selectedModel}
                        onFinish={finish}
                    />
                )}
            </div>

            <div className="onboarding-actions">
                {canGoBack && (
                    <Button variant="ghost" onClick={goBack} disabled={modelSaving}>
                        {t("onboarding.back")}
                    </Button>
                )}
                {stepIndex >= 0 && step !== "welcome" && (
                    <Button
                        variant="primary"
                        onClick={goNext}
                        disabled={!canGoNext || goingNext || modelSaving}
                    >
                        {t("onboarding.next")}
                    </Button>
                )}
            </div>
        </Modal>
    );
}
