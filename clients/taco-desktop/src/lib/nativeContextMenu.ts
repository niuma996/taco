/**
 * Suppresses the webview's native page menu in release builds.
 *
 * The webview draws four different native menus, and only one of them is the
 * page menu — the one offering Reload, shown when the click lands on plain
 * content. The other three (a text field's edit menu, a link's menu, a
 * selection's menu) are built per target and never carry Reload, so they stay
 * native: copying a code block, pasting into the composer and "Open Link"
 * keep working.
 *
 * macOS implements these as WKWebView NSMenus, so the page menu ships inside
 * the bundle unless the `contextmenu` event is canceled. Development builds
 * keep it: Inspect Element and Reload are how the webview inspector is
 * reached.
 */

/** Input types whose native menu is the page menu rather than an edit menu. */
const NON_TEXT_INPUT_TYPES = new Set([
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
]);

/** Targets whose native menu offers more than page commands. */
const NATIVE_MENU_TARGETS = [
    "textarea",
    '[contenteditable]:not([contenteditable="false"])',
    "a[href]",
    "img",
].join(", ");

interface ClientRect {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

interface ContextMenuRange {
    getClientRects(): { length: number; [index: number]: ClientRect };
}

export interface ContextMenuSelection {
    isCollapsed: boolean;
    rangeCount: number;
    getRangeAt(index: number): ContextMenuRange;
}

export type ContextMenuEventLike = Pick<
    MouseEvent,
    "target" | "defaultPrevented" | "clientX" | "clientY"
>;

function targetElement(target: EventTarget | null): Element | null {
    const node = target as Node | null;
    if (!node || typeof node.nodeType !== "number") return null;
    return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function hasNativeMenu(element: Element): boolean {
    if (element.closest(NATIVE_MENU_TARGETS)) return true;
    const input = element.closest("input");
    return Boolean(input && !NON_TEXT_INPUT_TYPES.has(input.type));
}

/**
 * WebKit offers Copy and Look Up only when the click lands on the selection
 * (on macOS it selects the word under the pointer first), so this hit-tests
 * the same rectangles instead of asking whether anything is selected at all.
 */
function isOnSelection(selection: ContextMenuSelection | null, x: number, y: number): boolean {
    if (!selection || selection.isCollapsed) return false;
    for (let i = 0; i < selection.rangeCount; i++) {
        const rects = selection.getRangeAt(i).getClientRects();
        for (let j = 0; j < rects.length; j++) {
            const rect = rects[j];
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Whether the click would open a menu of page commands only. A menu an app
 * handler already claimed is left alone.
 */
export function shouldHideNativeContextMenu(
    event: ContextMenuEventLike,
    selection: ContextMenuSelection | null,
): boolean {
    if (event.defaultPrevented) return false;
    const element = targetElement(event.target);
    if (element && hasNativeMenu(element)) return false;
    return !isOnSelection(selection, event.clientX, event.clientY);
}

/**
 * Hides the native page menu. The listener sits on the window in the bubble
 * phase, so React's own contextmenu handlers — attached to the root element —
 * run first and their `preventDefault` is respected.
 */
export function installNativeContextMenuGuard(target: Window = window): () => void {
    const onContextMenu = (event: MouseEvent) => {
        if (shouldHideNativeContextMenu(event, target.getSelection())) {
            event.preventDefault();
        }
    };
    target.addEventListener("contextmenu", onContextMenu);
    return () => target.removeEventListener("contextmenu", onContextMenu);
}
