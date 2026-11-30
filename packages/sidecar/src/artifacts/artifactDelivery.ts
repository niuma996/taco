import { makeImCwd } from "@taco-ai/protocol";
import type { ChannelRegistry } from "../channels/registry.ts";
import type { SendFileResult } from "../channels/types.ts";
import { createLogger } from "../lib/logger.ts";
import type { ArtifactStore, Snapshot } from "./artifactStore.ts";
import { ArtifactTooLarge, artifactBytes } from "./artifactZip.ts";

const log = createLogger("artifacts");
const RETRY_MS = 15_000;
const MAX_ATTEMPTS = 4;
const DEADLINE_MS = 60 * 60 * 1000;

/** The only consumer of persisted attachment intents. A crash in `sending` is ambiguous. */
export class ArtifactDeliverer {
    private timer?: ReturnType<typeof setInterval>;
    private running?: Promise<void>;
    private enabled = false;
    private rescan = false;
    private readonly deleting = new Set<string>();

    constructor(
        private readonly store: ArtifactStore,
        private readonly channels: Pick<
            ChannelRegistry,
            "sendFile" | "sendText" | "maxAttachmentBytes"
        >,
        private readonly authorize: (record: Snapshot) => boolean,
    ) {}

    start(): void {
        this.enabled = true;
        this.store.onPending = () => {
            this.rescan = true;
            void this.drain();
        };
        this.timer ??= setInterval(() => {
            void this.drain();
        }, RETRY_MS);
        this.timer.unref?.();
        void this.drain();
    }

    async stop(): Promise<void> {
        this.enabled = false;
        this.store.onPending = undefined;
        clearInterval(this.timer);
        this.timer = undefined;
        await this.running;
    }

    drain(): Promise<void> {
        if (!this.enabled) return Promise.resolve();
        this.running ??= this.runUntilIdle()
            .catch(() => log.warn("artifact delivery pass failed"))
            .finally(() => {
                this.running = undefined;
            });
        return this.running;
    }

    async removeSession(workspace: string, sessionId: string): Promise<void> {
        const key = JSON.stringify([workspace, sessionId]);
        this.deleting.add(key);
        try {
            await this.running;
            await this.store.removeSession(workspace, sessionId);
        } finally {
            this.deleting.delete(key);
        }
    }

    private permits(record: Snapshot): boolean {
        const target = record.delivery?.target;
        return Boolean(
            this.enabled &&
                target &&
                !this.deleting.has(JSON.stringify([record.workspace, record.sessionId])) &&
                makeImCwd(target.channelId, target.peerId, target.chatId) === record.workspace &&
                this.authorize(record),
        );
    }

    private async runUntilIdle(): Promise<void> {
        do {
            this.rescan = false;
            await this.run();
        } while (this.enabled && this.rescan);
    }

    private async run(): Promise<void> {
        for (const record of await this.store.scan()) {
            if (!this.enabled) break;
            const delivery = record.delivery;
            if (!delivery) continue;
            if (delivery.status === "sending") {
                await this.store.updateDelivery(record, "unknown", { reason: "interrupted" });
                continue;
            }
            if (!this.permits(record)) {
                await this.store.updateDelivery(record, "failed", { reason: "revoked" });
                continue;
            }
            if (Date.now() - record.createdAt >= DEADLINE_MS) {
                await this.settle(record, { kind: "permanentFailure", code: "expired" });
                continue;
            }
            if (delivery.nextAt > Date.now()) continue;
            const { target } = delivery;
            const cap = this.channels.maxAttachmentBytes(target.channelId);
            if (
                !(await this.store.updateDelivery(record, "sending", {
                    attempts: delivery.attempts + 1,
                }))
            )
                continue;
            if (!cap) {
                await this.settle(
                    record,
                    cap === undefined
                        ? { kind: "unavailable", code: "channel_unavailable" }
                        : { kind: "permanentFailure", code: "unsupported" },
                );
                continue;
            }
            let data: Buffer;
            try {
                data = await artifactBytes(this.store, record, cap);
            } catch (error) {
                await this.settle(record, {
                    kind: "permanentFailure",
                    code: error instanceof ArtifactTooLarge ? "too_large" : "snapshot_read_failed",
                });
                continue;
            }
            const fileName =
                record.artifact.name + (record.artifact.kind === "directory" ? ".zip" : "");
            const { bindingId, ...route } = target;
            const result = await this.channels.sendFile(route, bindingId, { data, fileName }, () =>
                this.permits(record),
            );
            await this.settle(record, result);
        }
    }

    private async settle(record: Snapshot, result: SendFileResult): Promise<void> {
        const delivery = record.delivery;
        if (!delivery) return;
        if (result.kind === "confirmed") {
            await this.store.updateDelivery(record, "confirmed");
            return;
        }
        if (
            (result.kind === "unavailable" ||
                (result.kind === "retryable" && delivery.attempts < MAX_ATTEMPTS)) &&
            Date.now() - record.createdAt < DEADLINE_MS
        ) {
            await this.store.updateDelivery(record, "pending", {
                attempts:
                    result.kind === "unavailable"
                        ? Math.max(0, delivery.attempts - 1)
                        : delivery.attempts,
                nextAt:
                    Date.now() +
                    Math.max(
                        RETRY_MS,
                        result.kind === "retryable" ? (result.retryAfterMs ?? 0) : 0,
                    ),
                reason: result.code,
            });
            return;
        }
        await this.store.updateDelivery(record, result.kind === "unknown" ? "unknown" : "failed", {
            reason: result.code,
        });
        if (
            !this.permits(record) ||
            !this.channels.maxAttachmentBytes(delivery.target.channelId) ||
            result.code === "binding_changed" ||
            result.code === "revoked"
        )
            return;
        const { target } = delivery;
        const text =
            result.kind === "unknown"
                ? "无法确认附件是否已送达，系统不会自动重发。"
                : "附件未能发送，产出物仍保留在 Taco 会话中。";
        await this.channels.sendText(target.channelId, target, text, {
            bindingId: target.bindingId,
        });
    }
}
