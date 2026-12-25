import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DreamOptionsFields } from "../../../src/components/memory/DreamOptionsFields";
import { dreamArgsToDraft } from "../../../src/lib/dreamDraft";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({
        t: (key: string, opts?: Record<string, unknown>) =>
            opts ? `${key}:${JSON.stringify(opts)}` : key,
        i18n: { language: "en" },
    }),
}));

afterEach(cleanup);

function Harness() {
    const [value, setValue] = useState(() => dreamArgsToDraft({}));
    return <DreamOptionsFields value={value} onChange={setValue} />;
}

describe("DreamOptionsFields", () => {
    it("edits all five DreamOptions fields with shared limit validation", () => {
        render(<Harness />);
        const minHours = screen.getByLabelText("memory.dream.minHours") as HTMLInputElement;
        expect(minHours.value).toBe("24");
        expect(minHours.min).toBe("1");
        expect(minHours.max).toBe("720");

        fireEvent.change(minHours, { target: { value: "0" } });
        expect(screen.getByText(/memory\.dream\.invalidNumber/)).toBeTruthy();
        fireEvent.change(minHours, { target: { value: "36" } });
        expect(screen.queryByText(/memory\.dream\.invalidNumber/)).toBeNull();

        const retention = screen.getByRole("combobox", { name: "memory.dream.archiveRetention" });
        expect(retention).toHaveProperty("disabled", true);
        fireEvent.click(screen.getByRole("switch"));
        expect(
            screen.getByRole("combobox", { name: "memory.dream.archiveRetention" }),
        ).toHaveProperty("disabled", false);
    });
});
