import type { JobScheduleSpec } from "@taco-ai/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ScheduleSpecFields } from "../../../src/components/schedules/ScheduleSpecFields";
import { scheduleToEditor } from "../../../src/lib/scheduleSpecDraft";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({
        t: (key: string, opts?: Record<string, unknown>) =>
            opts ? `${key}:${JSON.stringify(opts)}` : key,
        i18n: { language: "en" },
    }),
}));

import { vi } from "vitest";

afterEach(cleanup);

function Harness({ initial }: { initial: JobScheduleSpec }) {
    const [state, setState] = useState(() => scheduleToEditor(initial));
    return <ScheduleSpecFields value={state} onChange={setState} />;
}

describe("ScheduleSpecFields", () => {
    it("edits common daily presets without touching cron text or showing JSON", () => {
        render(<Harness initial={{ kind: "cron", expr: "0 9 * * *" }} />);
        expect(
            screen
                .getByRole("radio", { name: "schedules.scheduleMode.preset" })
                .getAttribute("aria-checked"),
        ).toBe("true");
        fireEvent.click(screen.getByRole("radio", { name: "schedules.preset.weekly" }));
        const time = screen.getByLabelText("schedules.presetTime") as HTMLInputElement;
        fireEvent.change(time, { target: { value: "14:30" } });
        expect(time.value).toBe("14:30");
        expect(screen.getByText(/14:30/)).toBeTruthy();
        expect(screen.queryByLabelText("schedules.fieldCronExpr")).toBeNull();
    });

    it("switches to fixed interval with unit select and preserves values", () => {
        render(<Harness initial={{ kind: "interval", ms: 90_000 }} />);
        fireEvent.click(screen.getByRole("radio", { name: "schedules.scheduleMode.interval" }));
        const input = screen.getByLabelText("schedules.intervalValueLabel") as HTMLInputElement;
        expect(input.value).toBe("90");
        fireEvent.change(input, { target: { value: "45" } });
        expect(
            (screen.getByLabelText("schedules.intervalValueLabel") as HTMLInputElement).value,
        ).toBe("45");
    });

    it("carries preset edits into custom cron and exposes an existing timezone in preset mode", () => {
        render(<Harness initial={{ kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" }} />);
        expect((screen.getByLabelText("schedules.fieldCronTz") as HTMLInputElement).value).toBe(
            "Asia/Shanghai",
        );
        const time = screen.getByLabelText("schedules.presetTime") as HTMLInputElement;
        fireEvent.change(time, { target: { value: "14:30" } });
        fireEvent.click(screen.getByRole("radio", { name: "schedules.scheduleMode.cron" }));
        expect((screen.getByLabelText("schedules.fieldCronExpr") as HTMLInputElement).value).toBe(
            "30 14 * * *",
        );
    });

    it("offers custom cron editing with live preview and invalid feedback", () => {
        render(<Harness initial={{ kind: "cron", expr: "0 9 * * *" }} />);
        fireEvent.click(screen.getByRole("radio", { name: "schedules.scheduleMode.cron" }));
        const cronInput = screen.getByLabelText("schedules.fieldCronExpr") as HTMLInputElement;
        fireEvent.change(cronInput, { target: { value: "17 4 * * *" } });
        expect(screen.getByText(/Daily at 04:17/)).toBeTruthy();

        fireEvent.change(cronInput, { target: { value: "bad cron" } });
        expect(screen.getByText("schedules.errorScheduleInvalid")).toBeTruthy();
    });
});
