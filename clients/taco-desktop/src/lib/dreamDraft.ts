import {
    DEFAULT_MEMORY_DREAM_ARGS,
    MEMORY_DREAM_LIMITS,
    type MemoryDreamArgs,
    parseMemoryDreamArgs,
} from "@taco-ai/protocol";

type DreamNumberField = keyof typeof MEMORY_DREAM_LIMITS;

export interface DreamOptionsDraft {
    minHours: string;
    staleDays: string;
    staleDaysDurable: string;
    archiveCleanupEnabled: boolean;
    archiveRetentionDays: string;
}

export const DREAM_NUMBER_FIELDS = (["minHours", "staleDays", "staleDaysDurable"] as const).map(
    (name) => ({ name, ...MEMORY_DREAM_LIMITS[name] }),
);

export function dreamArgsToDraft(
    args: Record<string, unknown> | MemoryDreamArgs,
): DreamOptionsDraft {
    const numberText = (key: DreamNumberField): string => {
        const value = args[key];
        return typeof value === "number" ? String(value) : String(DEFAULT_MEMORY_DREAM_ARGS[key]);
    };
    const retention = args.archiveRetentionDays;
    return {
        minHours: numberText("minHours"),
        staleDays: numberText("staleDays"),
        staleDaysDurable: numberText("staleDaysDurable"),
        archiveCleanupEnabled:
            typeof args.archiveCleanupEnabled === "boolean"
                ? args.archiveCleanupEnabled
                : DEFAULT_MEMORY_DREAM_ARGS.archiveCleanupEnabled,
        archiveRetentionDays: typeof retention === "number" ? String(retention) : "7",
    };
}

export function dreamDraftToArgs(draft: DreamOptionsDraft): MemoryDreamArgs {
    const retention = Number(draft.archiveRetentionDays);
    return {
        minHours: Number(draft.minHours.trim()),
        staleDays: Number(draft.staleDays.trim()),
        staleDaysDurable: Number(draft.staleDaysDurable.trim()),
        archiveCleanupEnabled: draft.archiveCleanupEnabled,
        ...(retention === 7 || retention === 30 || retention === 90
            ? { archiveRetentionDays: retention }
            : {}),
    };
}

export function isValidDreamDraft(draft: DreamOptionsDraft): boolean {
    return Object.keys(validateDreamDraft(draft)).length === 0;
}

export function validateDreamDraft(
    draft: DreamOptionsDraft,
): Partial<Record<DreamNumberField, true>> {
    const errors: Partial<Record<DreamNumberField, true>> = {};
    for (const { name } of DREAM_NUMBER_FIELDS) {
        const raw = draft[name].trim();
        const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
        if (!parseMemoryDreamArgs({ [name]: value }).ok) errors[name] = true;
    }
    return errors;
}
