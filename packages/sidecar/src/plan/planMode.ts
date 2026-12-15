/**
 * Plan-mode runtime state, plan document paths, and push-notification adapter.
 *
 * State lives in memory for the workspace lifetime; plan markdown documents
 * live under `<cwd>/.taco/plans/<slug>.md`.
 */

import { join } from "node:path";
import { PushMethods, type SessionId, type WorkspaceId } from "@taco-ai/protocol";
import type { EmitPushFn } from "../server/pushTypes.ts";

export interface PlanModeState {
    active: boolean;
    currentSlug: string | null;
}

export function createPlanModeState(): PlanModeState {
    return {
        active: false,
        currentSlug: null,
    };
}

export function enterPlanMode(state: PlanModeState, slug: string): void {
    state.active = true;
    state.currentSlug = slug;
}

export function exitPlanMode(state: PlanModeState): void {
    state.active = false;
    state.currentSlug = null;
}

export function isPlanModeActive(state: PlanModeState): boolean {
    return state.active;
}

export function getPlansDir(cwd: string): string {
    return join(cwd, ".taco", "plans");
}

export function getPlanPath(plansDir: string, slug: string): string {
    return join(plansDir, `${slug}.md`);
}

export interface PlanSnapshotPublisher {
    publishPlanState(
        cwd: WorkspaceId,
        sessionId: SessionId,
        state: { active: boolean; currentSlug: string | null },
    ): void;
}

export class PlanPushAdapter implements PlanSnapshotPublisher {
    constructor(private readonly emitPush: EmitPushFn) {}
    publishPlanState(
        cwd: WorkspaceId,
        sessionId: SessionId,
        state: { active: boolean; currentSlug: string | null },
    ): void {
        this.emitPush(PushMethods.PlanStateUpdated, cwd, sessionId, { sessionId, ...state });
    }
}

export class NoopPlanPushAdapter implements PlanSnapshotPublisher {
    publishPlanState(): void {}
}
