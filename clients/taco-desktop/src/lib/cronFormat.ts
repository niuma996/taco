import { Cron } from "croner";

function createCron(expr: string, tz?: string): Cron | null {
    const trimmed = expr.trim();
    if (!trimmed) return null;
    try {
        return new Cron(trimmed, tz ? { timezone: tz } : {});
    } catch {
        return null;
    }
}

export function isValidCron(expr: string, tz?: string): boolean {
    const cron = createCron(expr, tz);
    return cron !== null && cron.nextRun() !== null;
}

/** Next fire strictly after `from` (defaults to now); null when invalid or never fires. */
export function nextCronRun(expr: string, tz?: string, from?: Date): Date | null {
    return createCron(expr, tz)?.nextRun(from) ?? null;
}

export function pad2(value: number | string): string {
    return String(value).padStart(2, "0");
}

/** Five whitespace-separated cron fields, or null for a different field count. */
export function splitCronFields(expr: string): string[] | null {
    const fields = expr.trim().split(/\s+/);
    return fields.length === 5 ? fields : null;
}

/** Non-negative integer field bounded by `max`, or null for wildcards, ranges and steps. */
export function parseCronInt(raw: string, max: number): number | null {
    if (!/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return value <= max ? value : null;
}

const WEEK_ZH = ["日", "一", "二", "三", "四", "五", "六"] as const;
const WEEK_EN = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
] as const;

/** Human label for common 5-field crons; null for complex expressions so callers show raw cron. */
export function describeCron(expr: string, lng: string, tz?: string): string | null {
    if (!isValidCron(expr, tz)) return null;
    const fields = splitCronFields(expr);
    if (!fields) return null;
    const zh = lng.startsWith("zh");

    if (fields[0] === "*") return null;

    const everyMin = /^\*\/(\d{1,2})$/.exec(fields[0]);
    if (
        everyMin &&
        fields[1] === "*" &&
        fields[2] === "*" &&
        fields[3] === "*" &&
        fields[4] === "*"
    ) {
        const n = Number(everyMin[1]);
        if (n >= 1 && n <= 59) return zh ? `每 ${n} 分钟` : `Every ${n} minutes`;
    }

    const minute = parseCronInt(fields[0], 59);
    if (minute === null) return null;
    if (fields[1] === "*" && fields[2] === "*" && fields[3] === "*" && fields[4] === "*") {
        return zh ? `每小时第 ${pad2(minute)} 分` : `Hourly at minute ${pad2(minute)}`;
    }

    const hour = parseCronInt(fields[1], 23);
    if (hour === null) return null;
    const time = `${pad2(hour)}:${pad2(minute)}`;

    if (fields[2] === "*" && fields[3] === "*" && fields[4] === "*") {
        return zh ? `每天 ${time}` : `Daily at ${time}`;
    }
    if (fields[2] === "*" && fields[3] === "*" && /^\d$/.test(fields[4])) {
        const rawDay = Number(fields[4]);
        if (rawDay > 7) return null;
        const day = rawDay === 7 ? 0 : rawDay;
        return zh ? `每周${WEEK_ZH[day]} ${time}` : `Every ${WEEK_EN[day]} at ${time}`;
    }
    if (/^\d{1,2}$/.test(fields[2]) && fields[3] === "*" && fields[4] === "*") {
        const dayOfMonth = Number(fields[2]);
        if (dayOfMonth >= 1 && dayOfMonth <= 31) {
            return zh ? `每月 ${dayOfMonth} 日 ${time}` : `Monthly on day ${dayOfMonth} at ${time}`;
        }
    }
    return null;
}
