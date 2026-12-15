/**
 * waitForEvent — resolve when a one-shot signal fires, or time out.
 *
 * The caller adapts its own event source via `subscribe` (which returns the
 * matching `unsubscribe`). `cancel()` ends the wait early with `false` — used
 * when the operation that would produce the signal fails on another path.
 */

export interface WaitForEventOptions {
    timeoutMs: number;
    subscribe: (listener: () => void) => () => void;
}

export interface WaitForEvent {
    promise: Promise<boolean>;
    cancel: () => void;
}

export function waitForEvent(opts: WaitForEventOptions): WaitForEvent {
    let resolve!: (received: boolean) => void;
    const promise = new Promise<boolean>((res) => {
        resolve = res;
    });
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const listener = (): void => finish(true);
    const timeout = setTimeout(() => finish(false), opts.timeoutMs);
    const finish = (received: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        unsubscribe?.();
        resolve(received);
    };
    unsubscribe = opts.subscribe(listener);
    // If subscribe fired the listener synchronously, finish() already ran with
    // unsubscribe still undefined — clean up now that we hold it.
    if (settled) unsubscribe?.();
    return { promise, cancel: () => finish(false) };
}

/**
 * Error thrown when a `withDeadline` wait times out. `code` is the stable
 * machine-routable token callers branch on (`HOOK_TIMEOUT`, `MCP_TIMEOUT`,
 * `SHELL_TIMEOUT`); `label` is the human-readable context that landed in the
 * message; `timeoutMs` is the budget that elapsed. Carrying all three on the
 * instance means callers do not have to inspect the message to know which
 * deadline fired, and a typed `instanceof` check is enough — both of those are
 * the alternatives that go wrong in nested timeouts where one outer wrapper's
 * expiry reads as another inner wrapper's.
 */
export class DeadlineError extends Error {
    readonly code: string;
    readonly label: string;
    readonly timeoutMs: number;
    constructor(code: string, label: string, timeoutMs: number) {
        super(`${label} timed out after ${timeoutMs}ms`);
        this.name = "DeadlineError";
        this.code = code;
        this.label = label;
        this.timeoutMs = timeoutMs;
    }
}

export interface WithDeadlineOptions {
    /** Maximum wait before the local race wins. Must be a positive integer <= 2_147_483_647. */
    readonly timeoutMs: number;
    /**
     * Stable machine-routable token identifying which capability's timeout
     * fired. Surfaced on `DeadlineError.code` so retry / fall-back logic
     * branches on the value rather than parsing the message.
     */
    readonly code: string;
    /**
     * Human-readable context that lands in the error message. Distinct from
     * `code` so logs stay readable while routing stays stable: e.g.
     * code `"MCP_TIMEOUT"`, label `"mcp server foo: connect"`.
     */
    readonly label: string;
    /**
     * Caller-supplied abort signal (e.g. session stop). Combined with the
     * deadline signal so either cancels the underlying call.
     */
    readonly externalSignal?: AbortSignal;
    /**
     * Called once if the deadline fires before the promise resolves. Use it
     * to dispose of resources the local race cannot reach (stdio child,
     * in-flight HTTP request). Must not throw — failures are swallowed.
     */
    readonly onTimeout?: () => void | Promise<void>;
}

/**
 * Largest delay Node's setTimeout accepts before overflowing signed 32-bit int and
 * silently clamping to 1ms with TimeoutOverflowWarning.
 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Races `promise` against a local deadline timer. The deadline signal is
 * fused with `externalSignal` so either can cancel the underlying call,
 * and `onTimeout` runs once if the local timer wins so the caller can
 * dispose of resources the race cannot reach itself.
 *
 * Two-layer cancellation exists because not every SDK call respects its
 * AbortSignal (e.g. stuck on a native IO read): the local race is the
 * backstop, while `onTimeout` is for freeing the child process / connection
 * the race can never cancel itself.
 *
 * The race rejects with `DeadlineError` carrying `code` / `label` /
 * `timeoutMs` so a typed check is enough to route — message parsing would
 * drift the moment a label changes.
 */
export async function withDeadline<T>(promise: Promise<T>, opts: WithDeadlineOptions): Promise<T> {
    const { timeoutMs, code, label, externalSignal, onTimeout } = opts;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(
            `withDeadline: timeoutMs must be a positive finite number, got ${timeoutMs}`,
        );
    }
    // Require an integer delay <= 2^31 - 1 so fractional ms aren't silently
    // truncated and oversized delays don't overflow Node's int32 timer into 1ms.
    if (!Number.isInteger(timeoutMs)) {
        throw new Error(`withDeadline: timeoutMs must be an integer, got ${timeoutMs}`);
    }
    if (timeoutMs > MAX_TIMEOUT_MS) {
        throw new Error(
            `withDeadline: timeoutMs must be at most ${MAX_TIMEOUT_MS}, got ${timeoutMs}`,
        );
    }
    if (externalSignal?.aborted) {
        throw new DeadlineError(code, label, timeoutMs);
    }
    // setTimeout + AbortController is used for the local deadline instead of
    // AbortSignal.timeout(): Node's AbortSignal.timeout creates an unref'd timer
    // (letting the event loop exit before the deadline when no other ref'd handle
    // exists) and cannot be cleared on fast settlement. AbortSignal.any still
    // combines externalSignal without manual add/removeEventListener bookkeeping.
    const timeoutAc = new AbortController();
    const timer = setTimeout(() => timeoutAc.abort(), timeoutMs);
    const signal = externalSignal
        ? AbortSignal.any([externalSignal, timeoutAc.signal])
        : timeoutAc.signal;
    const abortRace = rejectOnAbort(signal, code, label, timeoutMs);
    try {
        return await Promise.race([promise, abortRace.promise]);
    } catch (err) {
        // The local deadline won the race only when the timeout signal is the
        // one that aborted — an external abort leaves it untouched.
        if (timeoutAc.signal.aborted && !externalSignal?.aborted && onTimeout) {
            try {
                await onTimeout();
            } catch {
                // Swallow — the deadline reject is the user-visible error;
                // cleanup failures are not actionable here.
            }
        }
        throw err;
    } finally {
        clearTimeout(timer);
        abortRace.dispose();
    }
}

function rejectOnAbort(
    signal: AbortSignal,
    code: string,
    label: string,
    timeoutMs: number,
): { promise: Promise<never>; dispose: () => void } {
    let onAbort: (() => void) | undefined;
    const promise = new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
            reject(new DeadlineError(code, label, timeoutMs));
            return;
        }
        onAbort = () => reject(new DeadlineError(code, label, timeoutMs));
        signal.addEventListener("abort", onAbort, { once: true });
    });
    return {
        promise,
        dispose: () => {
            if (onAbort) {
                signal.removeEventListener("abort", onAbort);
                onAbort = undefined;
            }
        },
    };
}

/**
 * Single-flight a per-key async factory. Concurrent calls for the same key
 * share one in-flight promise; later calls after the promise resolves or
 * rejects retry the factory (failures are not cached).
 *
 * The map entry is cleared exactly once the shared promise settles, so a
 * rejection does not poison subsequent callers — they get a fresh attempt.
 *
 * Used by SidecarServer.ensureWorkspace to keep N concurrent RPCs from
 * running the cold-start path (asset loading, MCP discovery, push wiring)
 * more than once for the same workspace.
 */
export class SingleFlight<K, V> {
    private readonly inflight = new Map<K, Promise<V>>();
    constructor(private readonly factory: (key: K) => Promise<V>) {}

    async run(key: K): Promise<V> {
        const cached = this.inflight.get(key);
        if (cached) return cached;
        const work = this.factory(key);
        this.inflight.set(key, work);
        // Drop the entry once the shared promise settles, but only if it
        // still points to the same promise — a new run() between here and
        // the resolution may have replaced it. Using .then with an empty
        // rejection handler instead of .finally avoids creating a follow-up
        // rejection when `work` itself rejects (Promise.prototype.finally
        // returns a new promise that rejects with the same reason).
        work.then(
            () => {
                if (this.inflight.get(key) === work) this.inflight.delete(key);
            },
            () => {
                if (this.inflight.get(key) === work) this.inflight.delete(key);
            },
        );
        return work;
    }

    /** Drop every in-flight promise. Awaiters will observe whatever the
     *  factory already threw, not a cancelled value. */
    clear(): void {
        this.inflight.clear();
    }
}

/** Release every resource in dependency order, then report failures together. */
export async function disposeInOrder(
    disposers: ReadonlyArray<() => void | Promise<void>>,
): Promise<void> {
    const errors: unknown[] = [];
    for (const dispose of disposers) {
        try {
            await dispose();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length) throw new AggregateError(errors, "resource disposal failed");
}
