/**
 * Resize suppression — marks body (data-panel-resizing) so CSS drops panel width transition for non-layout-animation width changes.
 * Sidebar collapse wants transition; live drag, keyboard steps, and window resize must apply immediately without lag/trailing.
 * Clear on next frame (after CSS layout), not same tick, or transition starts after all.
 * Reference-counted holders so overlapping drag + resize keep mark until last releases.
 */

/** Marks the body so CSS can drop panel transitions. */
const RESIZING_ATTRIBUTE = "data-panel-resizing";

/** Live suppression holders. The mark is set while any of them is held. */
let holders = 0;

function sync(): void {
    if (holders > 0) {
        document.body.setAttribute(RESIZING_ATTRIBUTE, "true");
    } else {
        document.body.removeAttribute(RESIZING_ATTRIBUTE);
    }
}

/**
 * Run `apply` with the panel transition suppressed, releasing the mark once
 * the new width has been laid out.
 *
 * The mark is set before `apply` so the layout that follows sees it, and
 * cleared on the next frame so the transition cannot start on that width.
 */
export function applyWithoutTransition(apply: () => void): void {
    holders += 1;
    sync();
    apply();
    requestAnimationFrame(() => {
        holders -= 1;
        sync();
    });
}

/**
 * Hold the suppression mark until the returned function releases it.
 *
 * Used for the window resize, where the width is re-derived on every frame
 * of the drag: releasing between frames would restart the transition each
 * time and the panel would never catch up. The handle is idempotent — calling
 * release twice does not drop another holder's mark.
 */
export function holdTransitionSuppressed(): () => void {
    holders += 1;
    sync();
    let released = false;
    return () => {
        if (released) return;
        released = true;
        holders -= 1;
        sync();
    };
}
