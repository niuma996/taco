import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { afterEach, expect, it, vi } from "vitest";
import { PaneSearch } from "../../src/components/PaneSearch";
import en from "../../src/i18n/locales/en.json";
import zh from "../../src/i18n/locales/zh.json";

afterEach(cleanup);

it("labels the clear button in both languages and preserves Escape to close", async () => {
    const i18n = createInstance();
    await i18n.use(initReactI18next).init({
        lng: "en",
        fallbackLng: "en",
        resources: { en: { translation: en }, zh: { translation: zh } },
        interpolation: { escapeValue: false },
    });
    const onQueryChange = vi.fn();
    const onOpenChange = vi.fn();
    render(
        <I18nextProvider i18n={i18n}>
            <PaneSearch
                query="agent"
                initiallyOpen
                onQueryChange={onQueryChange}
                onOpenChange={onOpenChange}
            />
        </I18nextProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(onQueryChange).toHaveBeenCalledWith("");
    await i18n.changeLanguage("zh");
    expect(screen.getByRole("button", { name: "清空搜索" })).toBeDefined();

    fireEvent.keyDown(screen.getByRole("textbox", { name: "搜索" }), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.getByRole("button", { name: "搜索" }).getAttribute("aria-expanded")).toBe(
        "false",
    );
});

it("removes both input and clear button from Tab order while closed", async () => {
    const i18n = createInstance();
    await i18n.use(initReactI18next).init({
        lng: "en",
        fallbackLng: "en",
        resources: { en: { translation: en }, zh: { translation: zh } },
        interpolation: { escapeValue: false },
    });
    render(
        <I18nextProvider i18n={i18n}>
            <PaneSearch query="agent" onQueryChange={() => {}} />
        </I18nextProvider>,
    );

    const input = screen.getByRole("textbox", { name: "Search", hidden: true });
    const clear = screen.getByRole("button", { name: "Clear search", hidden: true });
    expect(input.tabIndex).toBe(-1);
    expect(clear.tabIndex).toBe(-1);

    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(input.tabIndex).toBe(0);
    expect(clear.tabIndex).toBe(0);
});
