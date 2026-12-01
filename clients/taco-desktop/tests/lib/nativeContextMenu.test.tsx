/**
 * Native context menu guard tests — the release build drops the webview's
 * native page menu (Reload / Back / Forward) outside of editable content.
 *
 * Run:
 *   pnpm --filter @taco-ai/desktop test:context-menu
 */

import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "vitest";
import {
    type ContextMenuEventLike,
    type ContextMenuSelection,
    installNativeContextMenuGuard,
    shouldHideNativeContextMenu,
} from "../../src/lib/nativeContextMenu";

afterEach(() => {
    document.body.replaceChildren();
});

/** Mounts markup and returns the element matching `selector`. */
function mount(html: string, selector: string): Element {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const element = container.querySelector(selector);
    assert.ok(element, `no element matches ${selector}`);
    return element;
}

/** Dispatches a right-click and reports whether the menu was suppressed. */
function rightClick(target: Element): boolean {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
}

describe("installNativeContextMenuGuard", () => {
    it("hides the page menu on ordinary content", () => {
        const dispose = installNativeContextMenuGuard();
        assert.equal(rightClick(mount("<p>hello</p>", "p")), true);
        dispose();
    });

    it("keeps the native menu in a text field", () => {
        const dispose = installNativeContextMenuGuard();
        assert.equal(rightClick(mount("<textarea></textarea>", "textarea")), false);
        dispose();
    });

    it("keeps the native menu in a text input", () => {
        const dispose = installNativeContextMenuGuard();
        assert.equal(rightClick(mount('<input type="text" />', "input")), false);
        dispose();
    });

    it("keeps the native menu in editable content", () => {
        const dispose = installNativeContextMenuGuard();
        assert.equal(rightClick(mount('<div contenteditable="true"></div>', "div")), false);
        dispose();
    });

    it("keeps the native menu on links and images", () => {
        const dispose = installNativeContextMenuGuard();
        assert.equal(rightClick(mount('<a href="https://example.com">link</a>', "a")), false);
        assert.equal(rightClick(mount('<img src="x.png" />', "img")), false);
        dispose();
    });

    it("keeps the native menu on a child of a link", () => {
        const dispose = installNativeContextMenuGuard();
        assert.equal(
            rightClick(mount('<a href="https://example.com"><span>link</span></a>', "span")),
            false,
        );
        dispose();
    });

    it("hides the page menu on inputs that carry no text", () => {
        const dispose = installNativeContextMenuGuard();
        assert.equal(rightClick(mount('<input type="checkbox" />', "input")), true);
        dispose();
    });

    it("stops suppressing once the guard is disposed", () => {
        const dispose = installNativeContextMenuGuard();
        dispose();
        assert.equal(rightClick(mount("<p>hello</p>", "p")), false);
    });
});

describe("shouldHideNativeContextMenu", () => {
    const selection = (rect: { left: number; right: number; top: number; bottom: number }) =>
        ({
            isCollapsed: false,
            rangeCount: 1,
            getRangeAt: () => ({ getClientRects: () => [rect] }),
        }) as ContextMenuSelection;

    const event = (target: Element, overrides: Partial<ContextMenuEventLike> = {}) =>
        ({
            target,
            defaultPrevented: false,
            clientX: 0,
            clientY: 0,
            ...overrides,
        }) as ContextMenuEventLike;

    it("keeps the native menu when the click lands on a selection", () => {
        const paragraph = mount("<p>hello</p>", "p");
        const onSelection = selection({ left: 0, right: 100, top: 0, bottom: 20 });
        assert.equal(shouldHideNativeContextMenu(event(paragraph), onSelection), false);
    });

    it("hides the page menu when the click misses the selection", () => {
        const paragraph = mount("<p>hello</p>", "p");
        const onSelection = selection({ left: 0, right: 10, top: 0, bottom: 10 });
        const miss = event(paragraph, { clientX: 50, clientY: 50 });
        assert.equal(shouldHideNativeContextMenu(miss, onSelection), true);
    });

    it("leaves a menu an app handler already claimed alone", () => {
        const paragraph = mount("<p>hello</p>", "p");
        const claimed = event(paragraph, { defaultPrevented: true });
        assert.equal(shouldHideNativeContextMenu(claimed, null), false);
    });
});
