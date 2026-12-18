/**
 * Durable per-parent subagent run timing, keyed by the parent tool call that
 * owns the run. Push frames carry the same values live; this value store keeps
 * them across reloads so history replay can still show a duration.
 */

import type { SessionId } from "@taco-ai/protocol";
import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import { KeyedQueue } from "../../store/serial.ts";
import type { Context, Session } from "../pi/types.ts";
import { value } from "../pi/values.ts";
import type { SessionRegistry } from "../session/sessionRegistry.ts";

const log = createLogger("sidecar.subagentRunTimes");

export interface SubagentRunTime {
    startedAt: number;
    settledAt?: number;
}

export type SubagentRunTimes = Record<string, SubagentRunTime>;

const SUBAGENT_RUN_TIMES = value<SubagentRunTimes>("taco.subagent.runTimes");

async function readSessionRunTimes(
    session: Session,
    context: Context = harnessContext,
): Promise<SubagentRunTimes> {
    const stored = await session.getValue(SUBAGENT_RUN_TIMES, context);
    return stored?.value ?? {};
}

/** Serializes read-modify-write updates for each parent session's timing map. */
export class SubagentRunTimeStore {
    private readonly queue = new KeyedQueue();

    constructor(private readonly registry: SessionRegistry) {}

    record(
        parentSessionId: SessionId,
        parentToolCallId: string,
        timing: SubagentRunTime,
    ): Promise<void> {
        return this.queue
            .run(String(parentSessionId), async () => {
                await this.registry.withSession(parentSessionId, async (session) => {
                    const existing = await readSessionRunTimes(session);
                    const current = existing[parentToolCallId];
                    const settledAt =
                        timing.settledAt ??
                        (current?.startedAt === timing.startedAt ? current.settledAt : undefined);
                    await session.setValue(
                        SUBAGENT_RUN_TIMES,
                        {
                            ...existing,
                            [parentToolCallId]: {
                                startedAt: timing.startedAt,
                                ...(settledAt !== undefined ? { settledAt } : {}),
                            },
                        },
                        harnessContext,
                    );
                });
            })
            .catch((error: unknown) => {
                log.warn("failed to record subagent run timing", {
                    parentSessionId,
                    parentToolCallId,
                    error: error instanceof Error ? error.message : String(error),
                });
            });
    }

    read(parentSessionId: SessionId): Promise<SubagentRunTimes> {
        return this.queue.run(String(parentSessionId), () =>
            this.registry.withSession(parentSessionId, (session) => readSessionRunTimes(session)),
        );
    }
}
