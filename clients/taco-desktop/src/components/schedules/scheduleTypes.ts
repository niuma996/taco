export interface ScheduleTargetInfo {
    readonly label: string;
    readonly detail: string;
}

export type ScheduleTargets = Readonly<Record<string, ScheduleTargetInfo>>;
