/**
 * WindowControls — custom min/maximize/close buttons for frameless Windows and
 * Linux windows. macOS uses the native Tauri overlay traffic lights.
 */

import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Square, X } from "lucide-react";
import { useEffect, useState } from "react";

import { useT } from "../i18n/useI18n";

export function WindowControls() {
    const { t } = useT();
    const [maximized, setMaximized] = useState(false);

    useEffect(() => {
        const win = getCurrentWindow();
        let disposed = false;
        const unlistens: Array<() => void> = [];

        void win
            .isMaximized()
            .then((v) => {
                if (!disposed) setMaximized(v);
            })
            .catch(() => {});

        void win
            .onResized(() => {
                void win
                    .isMaximized()
                    .then((v) => {
                        if (!disposed) setMaximized(v);
                    })
                    .catch(() => {});
            })
            .then((fn) => {
                if (disposed) fn();
                else unlistens.push(fn);
            })
            .catch(() => {});

        return () => {
            disposed = true;
            for (const fn of unlistens) fn();
        };
    }, []);

    const win = getCurrentWindow();
    const onMinimize = () => void win.minimize().catch(() => {});
    const onToggleMaximize = () => void win.toggleMaximize().catch(() => {});
    const onClose = () => void win.close().catch(() => {});

    // Windows / Linux: square buttons on the right; close gets a red hover.
    return (
        <div className="window-controls window-controls--win" aria-label={t("window.controls")}>
            <button
                type="button"
                className="window-control-btn"
                onClick={onMinimize}
                aria-label={t("window.minimize")}
                title={t("window.minimize")}
            >
                <Minus size={16} aria-hidden="true" />
            </button>
            <button
                type="button"
                className="window-control-btn"
                onClick={onToggleMaximize}
                aria-label={maximized ? t("window.restore") : t("window.maximize")}
                title={maximized ? t("window.restore") : t("window.maximize")}
            >
                <Square size={13} aria-hidden="true" />
            </button>
            <button
                type="button"
                className="window-control-btn window-control-btn--close"
                onClick={onClose}
                aria-label={t("window.hide")}
                title={t("window.hide")}
            >
                <X size={16} aria-hidden="true" />
            </button>
        </div>
    );
}
