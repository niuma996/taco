import assert from "node:assert/strict";
import { test } from "node:test";
import {
    asWorkspaceId,
    CURRENT_SESSION_FORMAT_VERSION,
    ErrorCodes,
    JsonRpcErrorCodes,
    SIDECAR_PROTOCOL_VERSION,
} from "@taco-ai/protocol";
import { FAST_RPC_METHODS, FAST_RPC_TIMEOUT_MS, UNBOUNDED_RPC_METHODS } from "@taco-ai/shared";
import { TacoClient } from "../../src/lib/clients/tacoClient.ts";
import type { SidecarClient, SidecarExit, SidecarFrame } from "../../src/lib/sidecar.ts";

class FakeSidecarClient implements SidecarClient {
    private pushHandler?: (frame: SidecarFrame) => void;
    private exitHandler?: (exit: SidecarExit) => void;
    readonly sent: Array<{ cwd: string; frame: Record<string, unknown> }> = [];
    /** instanceId reported in initialize responses — bump to simulate daemon replacement. */
    instanceId = "instance-1";
    /** Makes ensureWorkspace throw for the given cwd — simulates Rust spawn failure. */
    readonly failEnsureFor = new Set<string>();
    /** When false: receiving initialize does not reply — simulates server unresponsive / process half-dead. */
    ackInitialize = true;
    methods = ["initialize"];

    /** Initialize request count — asserts "one process only handshakes once". */
    initializeCount(): number {
        return this.sent.filter((s) => (s.frame as { method?: string }).method === "initialize")
            .length;
    }

    async ensureWorkspace(cwd: string): Promise<null> {
        if (this.failEnsureFor.has(cwd)) {
            throw new Error(`simulated spawn failure for ${cwd}`);
        }
        return null;
    }

    async send(cwd: string, frame: object): Promise<void> {
        this.sent.push({ cwd, frame: frame as Record<string, unknown> });
        // Auto-ack the `initialize` handshake so the `not_initialized` guard
        // does not time out in tests that don't care about the handshake.
        if (frame && (frame as { method?: string }).method === "initialize") {
            const req = frame as { id?: string };
            if (typeof req.id === "string" && this.ackInitialize) {
                queueMicrotask(() => {
                    this.pushHandler?.({
                        line: JSON.stringify({
                            jsonrpc: "2.0",
                            id: req.id,
                            result: {
                                serverVersion: "test",
                                serverCapabilities: {
                                    methods: this.methods,
                                    pushes: ["session.attached"],
                                },
                                protocolVersion: SIDECAR_PROTOCOL_VERSION,
                                sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
                                instanceId: this.instanceId,
                            },
                        }),
                    });
                });
            }
        }
    }

    async disposeAll(): Promise<void> {}

    async onPush(handler: (frame: SidecarFrame) => void): Promise<() => void> {
        this.pushHandler = handler;
        return () => {
            this.pushHandler = undefined;
        };
    }

    async onExit(handler: (exit: SidecarExit) => void): Promise<() => void> {
        this.exitHandler = handler;
        return () => {
            this.exitHandler = undefined;
        };
    }

    // PR4: upgrade-aware reconnect hooks. Tests flip these flags via the
    // public setters; default behavior (no marker, apply succeeds) is what
    // every existing test expects so we keep the default implementation
    // trivial.
    upgradeMarker = false;
    upgradeApplyCalls = 0;
    failUpgradeApply = false;
    async upgradeMarkerPresent(): Promise<boolean> {
        return this.upgradeMarker;
    }
    async upgradeApply(): Promise<string> {
        this.upgradeApplyCalls += 1;
        if (this.failUpgradeApply) throw new Error("simulated upgrade --apply failure");
        // Apply removes the marker (per the CLI's contract); mirror that here.
        this.upgradeMarker = false;
        return "";
    }

    emitExit(exit: SidecarExit): void {
        this.exitHandler?.(exit);
    }

    /** Push a synthetic response frame as if the server sent it. Tests use this
     *  to inject not_initialized errors or success results for non-initialize
     *  RPCs (which the fake otherwise leaves unanswered). */
    emitResponse(id: string, _ok: boolean, payload: Record<string, unknown>): void {
        this.pushHandler?.({
            line: JSON.stringify({ jsonrpc: "2.0", id, ...payload }),
        });
    }

    emitPush(frame: Record<string, unknown>): void {
        this.pushHandler?.({
            line: JSON.stringify({ jsonrpc: "2.0", ...frame }),
        });
    }

    /** Look up the most recent non-initialize frame's id. */
    lastNonInitializeId(): string | undefined {
        for (let i = this.sent.length - 1; i >= 0; i--) {
            const frame = this.sent[i].frame as { method?: string; id?: string };
            if (frame.method !== "initialize" && typeof frame.id === "string") {
                return frame.id;
            }
        }
        return undefined;
    }
}

/** Drain the microtask queue (setImmediate is not covered by mock timers). */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("desktop client waits for initialize and rejects pending RPC when its sidecar exits", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar, rpcTimeoutMs: 50 });
    await client.start(asWorkspaceId("/workspace/a"));

    const pending = client.call(asWorkspaceId("/workspace/a"), "session.list", {
        workspace: "/workspace/a",
    });
    // initialize + the session.list RPC = 2 frames sent.
    // `await Promise.resolve()` flushes the microtask that `ensureInitialized`
    // schedules inside `call()` (added by the cold-start hardening pass to close
    // the race where initialize + session.list arrived in one socket batch).
    await Promise.resolve();
    assert.equal(sidecar.sent.length, 2);
    // Process-level exit — no workspace field.
    sidecar.emitExit({ code: 1 });

    await assert.rejects(pending, /sidecar exited \(code 1\)/);
    await client.dispose();
});

test("concurrent starts subscribe to sidecar pushes once", async () => {
    // Each extra push listener re-parses and re-dispatches every frame, so a
    // duplicate doubled the cost of multi-MB history responses.
    class CountingSidecar extends FakeSidecarClient {
        pushSubscriptions = 0;
        override async onPush(handler: (frame: SidecarFrame) => void): Promise<() => void> {
            this.pushSubscriptions++;
            // Resolve on a later tick, as Tauri's listen() does, so a second
            // start() arrives while the first subscription is in flight.
            await new Promise((resolve) => setTimeout(resolve, 5));
            return super.onPush(handler);
        }
    }
    const sidecar = new CountingSidecar();
    const client = new TacoClient({ sidecar });
    await Promise.all([
        client.start(asWorkspaceId("/a")),
        client.start(asWorkspaceId("/b")),
        client.start(asWorkspaceId("/c")),
    ]);
    assert.equal(sidecar.pushSubscriptions, 1);
    await client.dispose();
});

test("dispose during an in-flight listen() releases the late listener", async () => {
    // A listener registered after dispose() would never be released and would
    // keep feeding a dead client every push.
    class SlowListenSidecar extends FakeSidecarClient {
        releasePush?: () => void;
        pushUnlistenCalls = 0;
        pushListenStarted?: () => void;
        readonly pushListenStartedP = new Promise<void>((resolve) => {
            this.pushListenStarted = resolve;
        });
        override async onPush(handler: (frame: SidecarFrame) => void): Promise<() => void> {
            this.pushListenStarted?.();
            await new Promise<void>((resolve) => {
                this.releasePush = resolve;
            });
            await super.onPush(handler);
            return () => {
                this.pushUnlistenCalls++;
            };
        }
    }
    const sidecar = new SlowListenSidecar();
    const client = new TacoClient({ sidecar });
    const started = client.start(asWorkspaceId("/a")).catch(() => {});
    await sidecar.pushListenStartedP;
    await client.dispose();
    sidecar.releasePush?.();
    await started;
    await flush();
    assert.equal(sidecar.pushUnlistenCalls, 1);
});

test("daemon replacement notifies epoch subscribers on the new handshake", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    const replacements: string[] = [];
    client.onWorkspaceEpochChanged((workspace) => replacements.push(workspace));

    await client.start(asWorkspaceId("/workspace/a"));
    await client.start(asWorkspaceId("/workspace/b"));
    // Exit itself must NOT fire epoch handlers — the dead daemon's owner set
    // is snapshotted (replacedCwds) and the epoch table keeps the old
    // instanceId, so the next handshake classifies the new daemon as
    // "replaced" and fires then, once the replacement is serving.
    sidecar.emitExit({ code: undefined });
    assert.deepEqual(replacements, []);

    sidecar.instanceId = "instance-2";
    await client.start(asWorkspaceId("/workspace/a"));
    assert.deepEqual(replacements.sort(), ["/workspace/a", "/workspace/b"]);
    await client.dispose();
});

test("a throwing workspace-epoch handler does not break the replacement handshake", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    const goodNotifications: string[] = [];
    // First subscriber throws; second must still fire on every replaced cwd,
    // and the shared handshake must settle as success.
    client.onWorkspaceEpochChanged(() => {
        throw new Error("simulated epoch handler failure");
    });
    client.onWorkspaceEpochChanged((workspace) => goodNotifications.push(workspace));

    await client.start(asWorkspaceId("/workspace/a"));
    await client.start(asWorkspaceId("/workspace/b"));
    // Replace daemon, then re-handshake so runInitialize observes "replaced".
    sidecar.emitExit({ code: undefined });
    sidecar.instanceId = "instance-2";
    // start() must succeed even with a throwing handler in the set — the
    // outer try/catch in runInitialize would have rejected initialization.
    await client.start(asWorkspaceId("/workspace/a"));
    assert.deepEqual(goodNotifications.sort(), ["/workspace/a", "/workspace/b"]);
    await client.dispose();
});

test("a failed start rejects the shared promise so concurrent waiters don't hang", async () => {
    const sidecar = new FakeSidecarClient();
    // Disable initialize acks so start blocks at awaitInitialization —
    // simulates slow/missing sidecar.
    sidecar.ackInitialize = false;
    // Short backstop: the exit below also schedules a reconnect loop, and the
    // production 10s handshake bound would keep it (and the process) alive.
    const client = new TacoClient({ sidecar, handshakeTimeoutMs: 60 });
    // Two concurrent starts share the same initialization promise.
    const first = client.start(asWorkspaceId("/workspace/a"));
    const second = client.start(asWorkspaceId("/workspace/b"));
    // Must yield before emitExit so both starts have fully resumed their
    // onPush/onExit awaits and created the shared initialization promise.
    // setImmediate fires after the microtask queue is drained, once is enough.
    // Without it emitExit fires synchronously while the promise is still
    // undefined; reject is a no-op and both starts block on the 10s
    // awaitInitialization timeout — this was the original bug in this test.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Process exit ⇒ shared promise is rejected; both starts fail immediately, no timeout.
    sidecar.emitExit({ code: 1 });
    const t = Date.now();
    await assert.rejects(first);
    await assert.rejects(second);
    const elapsed = Date.now() - t;
    // Key assertion: must fast-reject (<1s). Previously took 10s because emitExit
    // landed before the shared promise existed; reject was a no-op and both
    // starts went through awaitInitialization 10s timeout — fixed to reject in <1s.
    assert.ok(elapsed < 1000, `expected fast rejection, took ${elapsed}ms`);
    await client.dispose();
});

test("after process exit, a new start can rebuild readiness", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    sidecar.emitExit({ code: 1 }); // process dead — ensuredCwds / handshake state cleared
    // A new start must be able to rebuild the initialize handshake.
    await client.start(asWorkspaceId("/workspace/a"));
    await client.dispose();
});

test("a fresh client attaching to a running sidecar handshakes via initialize directly", async () => {
    // Reproduces a real scenario: webview reload / component tree rebuild creates a new
    // TacoClient while the shared sidecar process is still alive. The daemon no longer
    // broadcasts a per-connection hello; a late-joining client simply sends its own
    // `initialize` — no replay mechanism involved — and start resolves fast.
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });

    const t = Date.now();
    await client.start(asWorkspaceId("/workspace/a"));
    const elapsed = Date.now() - t;
    assert.ok(elapsed < 1000, `expected immediate readiness, took ${elapsed}ms`);
    assert.equal(sidecar.initializeCount(), 1);
    await client.dispose();
});

test("start() catch rejects the shared promise — not just handleExit", async () => {
    // Differs from the above test: does not rely on handleExit to trigger reject.
    // This tests start()'s catch path — when ensureWorkspace fails, the first start's
    // catch explicitly rejects the shared initialization promise, making concurrent
    // waiters fail immediately instead of each waiting the full 10s timeout.
    const sidecar = new FakeSidecarClient();
    sidecar.failEnsureFor.add("/workspace/a");
    sidecar.ackInitialize = false; // start(B)'s ensureWorkspace succeeds, blocks at awaitInitialization
    const client = new TacoClient({ sidecar });

    const first = client.start(asWorkspaceId("/workspace/a")); // ensureWorkspace throws immediately, catch triggers
    const second = client.start(asWorkspaceId("/workspace/b")); // shares the promise, waiting for initialize

    const t = Date.now();
    await assert.rejects(first, /simulated spawn failure for \/workspace\/a/);
    await assert.rejects(second);
    const elapsed = Date.now() - t;
    // Key assertion: must fast-reject (<1s). Without the explicit reject in start()'s
    // catch, second would block on its own 10s awaitInitialization timeout.
    assert.ok(elapsed < 1000, `expected fast rejection, took ${elapsed}ms`);

    await client.dispose();
});

test("start sends initialize before resolving", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    let initializeSent = false;
    const originalSend = sidecar.send.bind(sidecar);
    sidecar.send = async (cwd, frame) => {
        if ((frame as { method?: string }).method === "initialize") {
            initializeSent = true;
        }
        await originalSend(cwd, frame);
    };

    const startPromise = client.start(asWorkspaceId("/workspace/a"));
    // Initialize is sent during start()'s await chain, not before start() is called.
    assert.equal(initializeSent, false);
    await startPromise;
    assert.equal(initializeSent, true);
    // The first sent frame is `initialize`, not the user's RPC.
    assert.equal((sidecar.sent[0].frame as { method: string }).method, "initialize");
    await client.dispose();
});

test("a late-joining client handshakes independently on the same sidecar", async () => {
    // Webview reload creates a second TacoClient against the still-running
    // daemon. The server allows (and expects) one initialize per connection /
    // client instance — the late joiner must send its own.
    const sidecar = new FakeSidecarClient();
    const first = new TacoClient({ sidecar });
    await first.start(asWorkspaceId("/workspace/a"));
    assert.equal(sidecar.initializeCount(), 1);

    const second = new TacoClient({ sidecar });
    await second.start(asWorkspaceId("/workspace/b"));
    assert.equal(sidecar.initializeCount(), 2);

    await first.dispose();
    await second.dispose();
});

test("concurrent starts share one initialize", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await Promise.all([
        client.start(asWorkspaceId("/workspace/a")),
        client.start(asWorkspaceId("/workspace/b")),
        client.start(asWorkspaceId("/workspace/c")),
        client.start(asWorkspaceId("/workspace/d")),
    ]);
    assert.equal(sidecar.initializeCount(), 1);
    await client.dispose();
});

test("later workspace start reuses the same initialize", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    // After processInitialized, the second start should be a
    // no-op for the handshake (the `if (ensuredCwds.has) return` short-circuits
    // before runInitialize is touched). Confirms we do not re-handshake.
    const initBefore = sidecar.sent.filter(
        (s) => (s.frame as { method?: string }).method === "initialize",
    ).length;
    await client.start(asWorkspaceId("/workspace/b"));
    const initAfter = sidecar.sent.filter(
        (s) => (s.frame as { method?: string }).method === "initialize",
    ).length;
    // start /workspace/b does not send a new initialize (processInitialized gate).
    assert.equal(initAfter, initBefore);
    await client.dispose();
});

test("sidecar replacement triggers a fresh initialize", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    const initBefore = sidecar.initializeCount();
    // Replacement sidecar: the old process dies, the new one reports a
    // different instanceId. The next start must re-handshake.
    sidecar.emitExit({ code: undefined });
    sidecar.instanceId = "instance-2";
    await client.start(asWorkspaceId("/workspace/a"));
    const initAfter = sidecar.initializeCount();
    assert.ok(
        initAfter > initBefore,
        `expected new initialize after replacement, before=${initBefore} after=${initAfter}`,
    );
    await client.dispose();
});

test("an initialize timeout rejects the start", async () => {
    const sidecar = new FakeSidecarClient();
    // Override send to NOT auto-respond to initialize — the dispatcher will
    // time out via rpcTimeoutMs.
    const originalSend = sidecar.send.bind(sidecar);
    sidecar.send = async (cwd, frame) => {
        if ((frame as { method?: string }).method !== "initialize") {
            await originalSend(cwd, frame);
        }
    };
    const client = new TacoClient({ sidecar, rpcTimeoutMs: 80, handshakeTimeoutMs: 80 });
    await assert.rejects(client.start(asWorkspaceId("/workspace/a")), /initialize/);
    await client.dispose();
});

test("sends exactly one initialize per sidecar process", async () => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    assert.equal(sidecar.initializeCount(), 1, "one handshake per process");
    // The handshake is process-scoped client state, so the second workspace
    // must reuse the completed handshake rather than re-negotiating.
    await client.start(asWorkspaceId("/workspace/b"));
    assert.equal(sidecar.initializeCount(), 1, "second workspace must not re-handshake");
    await client.dispose();
});

test("process death mid-handshake rejects start immediately", async () => {
    const sidecar = new FakeSidecarClient();
    sidecar.ackInitialize = false; // handshake never answered
    const client = new TacoClient({ sidecar, rpcTimeoutMs: 60, handshakeTimeoutMs: 60 });
    const starting = client.start(asWorkspaceId("/workspace/a"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    sidecar.emitExit({ code: 1 });

    // Without handleExit rejecting processInitialization this sits on
    // awaitInitialization's own 10s timeout instead of failing now.
    const started = Date.now();
    await assert.rejects(starting);
    assert.ok(
        Date.now() - started < 3_000,
        `expected immediate rejection, took ${Date.now() - started}ms`,
    );
    await client.dispose();
});

test("a start after a failed handshake can still recover", async () => {
    const sidecar = new FakeSidecarClient();
    sidecar.ackInitialize = false;
    const client = new TacoClient({ sidecar, rpcTimeoutMs: 60, handshakeTimeoutMs: 60 });
    await assert.rejects(client.start(asWorkspaceId("/workspace/a")));

    // The sidecar recovers; start() itself drives the retry handshake.
    sidecar.ackInitialize = true;
    const started = Date.now();
    await client.start(asWorkspaceId("/workspace/b"));
    assert.ok(
        Date.now() - started < 3_000,
        `expected fast recovery, took ${Date.now() - started}ms`,
    );
    await client.dispose();
});

test("PR4: sidecar exit schedules an upgrade-aware reconnect that re-spawns", async (t) => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    t.mock.timers.enable({ apis: ["setTimeout"] });

    sidecar.emitExit({ code: 1, reason: "upgrade-pending" });

    // First backoff is 500ms; past it the reconnect attempt lands and the
    // second start re-handshakes.
    t.mock.timers.tick(500);
    await flush();
    assert.equal(sidecar.initializeCount(), 2, "reconnect must re-handshake");

    // No marker → no apply calls.
    assert.strictEqual(sidecar.upgradeApplyCalls, 0);
    assert.strictEqual(sidecar.upgradeMarker, false);

    await client.dispose();
});

test("PR4: sidecar exit triggers upgrade --apply when the marker is present", async (t) => {
    const sidecar = new FakeSidecarClient();
    sidecar.upgradeMarker = true;
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    t.mock.timers.enable({ apis: ["setTimeout"] });

    sidecar.emitExit({ code: 1, reason: "upgrade-pending" });

    // Wait for the first backoff + apply + new start to land.
    t.mock.timers.tick(500);
    await flush();
    assert.equal(sidecar.initializeCount(), 2, "reconnect must re-handshake");

    // upgradeApply was called exactly once (the marker cleared it).
    assert.strictEqual(sidecar.upgradeApplyCalls, 1);
    assert.strictEqual(sidecar.upgradeMarker, false);

    await client.dispose();
});

test("PR4: sidecar exit tolerates upgrade --apply failure (best-effort)", async (t) => {
    const sidecar = new FakeSidecarClient();
    sidecar.upgradeMarker = true;
    sidecar.failUpgradeApply = true;
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    t.mock.timers.enable({ apis: ["setTimeout"] });

    // Must not throw — the reconnect loop swallows the apply error and
    // proceeds to re-ensure against the existing binary.
    sidecar.emitExit({ code: 1, reason: "upgrade-pending" });
    t.mock.timers.tick(500);
    await flush();

    assert.equal(sidecar.initializeCount(), 2, "reconnect must continue after apply failure");
    assert.strictEqual(sidecar.upgradeApplyCalls, 1);
    // Marker stays set so the next exit can retry.
    assert.strictEqual(sidecar.upgradeMarker, true);

    await client.dispose();
});

test("PR4: dispose() does not schedule a reconnect (deliberate shutdown)", async (t) => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });

    // Wrap ensureWorkspace BEFORE start so we capture the initial call
    // plus any reconnect-driven ones.
    let ensureCalls = 0;
    const original = sidecar.ensureWorkspace.bind(sidecar);
    sidecar.ensureWorkspace = async (cwd: string) => {
        ensureCalls += 1;
        return original(cwd);
    };

    await client.start(asWorkspaceId("/workspace/a"));
    const callsAfterStart = ensureCalls;
    assert.ok(callsAfterStart >= 1, "start() should call ensureWorkspace");
    t.mock.timers.enable({ apis: ["setTimeout"] });

    await client.dispose();
    // Cover the first reconnect backoff + attempt; neither may happen.
    t.mock.timers.tick(800);
    await flush();

    // dispose must NOT trigger another ensureWorkspace; if it did, a
    // reconnect would have run (and called ensureWorkspace at least once).
    assert.strictEqual(ensureCalls, callsAfterStart);
});

// restartSidecar() reuses the client: dispose() then start(). A daemon exit
// after that must still reconnect, or the Rust slot stays empty and every
// call fails with "sidecar not started".
test("a client restarted after dispose() still reconnects on sidecar exit", async (t) => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    await client.dispose();
    await client.start(asWorkspaceId("/workspace/a"));
    const before = sidecar.initializeCount();
    t.mock.timers.enable({ apis: ["setTimeout"] });

    sidecar.emitExit({ code: undefined });
    t.mock.timers.tick(500);
    await flush();

    assert.equal(sidecar.initializeCount(), before + 1, "reconnect must re-handshake");
    await client.dispose();
});

test("PR4: multiple sidecar exits during one reconnect only schedule one loop", async (t) => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    t.mock.timers.enable({ apis: ["setTimeout"] });

    sidecar.upgradeMarker = true;
    sidecar.emitExit({ code: 1, reason: "upgrade-pending" });
    // A second exit while the reconnect loop is mid-backoff must NOT
    // spawn a parallel loop (which would race on processReadiness).
    sidecar.emitExit({ code: 1, reason: "second-exit" });

    t.mock.timers.tick(500);
    await flush();

    // The marker was present, but only one apply should have happened.
    // (A second loop would call apply again before clearing the marker.)
    assert.strictEqual(sidecar.upgradeApplyCalls, 1);

    await client.dispose();
});

test("call() self-heals a not_initialized error from a stale connection", async () => {
    // The daemon rejects non-initialize RPCs with not_initialized when the
    // per-connection handshake state isn't current (e.g. the desktop reconnected
    // after a daemon restart and its first call lands before the new handshake
    // settles). Without the retry, the user sees a 1000s dispatcher timeout;
    // with it, call() awaits the new handshake and succeeds.
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));

    const first = client.call<unknown, { ok: boolean }>(
        asWorkspaceId("/workspace/a"),
        "session.list",
        {
            workspace: "/workspace/a",
        },
    );
    // Wait one tick so sendOnce registers the pending before we push a response.
    await Promise.resolve();
    const firstId = sidecar.lastNonInitializeId();
    assert.ok(firstId, "expected a sent frame for session.list");
    // Server-side response: not_initialized. The call() retry path catches
    // this and re-sends once the new handshake resolves.
    sidecar.emitResponse(firstId, false, {
        error: {
            code: JsonRpcErrorCodes.NotInitialized,
            message: "stale connection",
            data: { code: ErrorCodes.NotInitialized },
        },
    });

    // After the retry, the dispatcher must re-send the same RPC and get a
    // success response. Wait for the new send to land, then respond with ok.
    await new Promise((resolve) => setImmediate(resolve));
    const secondId = sidecar.lastNonInitializeId();
    assert.ok(secondId, "expected a re-sent frame after not_initialized");
    assert.notEqual(
        secondId,
        firstId,
        "retry must use a fresh RPC id (the dispatcher rotates ids per send)",
    );
    sidecar.emitResponse(secondId, true, { result: { ok: true } });

    const result = await first;
    assert.deepEqual(result, { ok: true });
    await client.dispose();
});

test("call() does not retry not_initialized when the handshake itself fails", async () => {
    // The retry path re-runs ensureInitialized + awaitHandshake. If the
    // reconnect handshake fails (daemon gone, no initialize ack), the retry's
    // pending RPC must surface a real error rather than silently looping or
    // masking it as the original not_initialized. We use a short
    // rpcTimeoutMs so the unreplied retry deterministically rejects instead of
    // sitting on the dispatcher's 1,000,000ms default.
    const sidecar = new FakeSidecarClient();
    // Shrink the handshake backstop too: the failed reconnect this test
    // triggers retries in the background, and a real 10s bound per attempt
    // would keep the test process alive long after the assertions pass.
    const client = new TacoClient({ sidecar, rpcTimeoutMs: 80, handshakeTimeoutMs: 80 });
    await client.start(asWorkspaceId("/workspace/a"));

    const first = client.call(asWorkspaceId("/workspace/a"), "session.list", {
        workspace: "/workspace/a",
    });
    await Promise.resolve();
    const firstId = sidecar.lastNonInitializeId();
    assert.ok(firstId);
    sidecar.emitResponse(firstId, false, {
        error: {
            code: JsonRpcErrorCodes.NotInitialized,
            message: "stale connection",
            data: { code: ErrorCodes.NotInitialized },
        },
    });
    // Daemon dies AND will not ack the retry's reconnect handshake. Without
    // ackInitialize, the retry's ensureInitialized handshake hangs on the
    // dispatcher timeout — but the retry's own sendOnce also times out,
    // surfacing the error rather than blocking forever.
    sidecar.ackInitialize = false;
    sidecar.emitExit({ code: 1 });

    await assert.rejects(first);
    await client.dispose();
});

test("fast-tier RPCs are bounded when the daemon handshakes then goes silent", async (t) => {
    // Regression guard for the empty-sidebar cold start. The daemon accepts the
    // connection and completes `initialize`, then never answers anything else
    // (measured in the field: an OOM-dying daemon behaves exactly like this).
    // Before the tiered ceiling, `session.list` inherited the 1,000,000ms
    // default, so initFromStorage's await never settled and the sidebar stayed
    // empty with no error to catch. Mocked timers keep the 15s wait virtual.
    const sidecar = new FakeSidecarClient();
    // No rpcTimeoutMs: exercise the production default, which is what the
    // desktop constructs in App.tsx.
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    // The fake never answers non-initialize RPCs, which is exactly the wedged
    // daemon we need: handshake fine, everything after it silent.
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const pending = client.call(asWorkspaceId("/workspace/a"), "session.list", {
        workspace: "/workspace/a",
    });
    await flush();
    let settled: "pending" | "rejected" = "pending";
    const watched = pending.then(
        () => {
            settled = "pending";
        },
        () => {
            settled = "rejected";
        },
    );

    // Just before the fast ceiling: still in flight.
    t.mock.timers.tick(FAST_RPC_TIMEOUT_MS - 1000);
    await flush();
    assert.strictEqual(settled, "pending", "must not bail before the fast ceiling");

    // Crossing it must reject rather than hang until the long default.
    t.mock.timers.tick(1000);
    await watched;
    assert.strictEqual(settled, "rejected", "fast-tier RPC must be bounded");
    await assert.rejects(pending, /RPC timeout after 15000ms: session\.list/);
    await client.dispose();
});

test("model-bound RPCs keep the long ceiling and are not truncated", async (t) => {
    // The other half of the contract: a `session.prompt` can legitimately
    // stream for minutes, so it must NOT inherit the fast ceiling. If this
    // regresses, long agent turns would abort at 15s.
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const pending = client.call(asWorkspaceId("/workspace/a"), "session.prompt", {
        workspace: "/workspace/a",
        sessionId: "s-long",
    });
    let rejected = false;
    void pending.catch(() => {
        rejected = true;
    });

    // Past the fast ceiling — a prompt must still be in flight even before any
    // session push arrives.
    await flush();
    t.mock.timers.tick(FAST_RPC_TIMEOUT_MS + 2000);
    await flush();
    assert.strictEqual(rejected, false, "prompt must not be cut off at the fast ceiling");

    // Once the daemon emits a session push (confirming receipt), the fixed
    // 1000s wall-clock timer is disarmed so multi-hour turns with foreground
    // subagents stay in flight until the server responds or the transport exits.
    sidecar.emitPush({
        method: "session.event",
        workspace: "/workspace/a",
        session: "s-long",
        seq: 1,
        params: { event: { type: "run_start" } },
    });
    await flush();
    t.mock.timers.tick(1_500_000);
    await flush();
    assert.strictEqual(
        rejected,
        false,
        "confirmed prompt must not time out at the default RPC ceiling",
    );

    // Conversely, an unacknowledged prompt against a wedged daemon still hits
    // the default RPC timeout even if unrelated session pushes (metadata,
    // subagent, or non-run_start events) arrive in the meantime.
    const wedged = client.call(asWorkspaceId("/workspace/a"), "session.prompt", {
        workspace: "/workspace/a",
        sessionId: "s-wedged",
    });
    let wedgedErr: unknown;
    const wedgedWatched = wedged.catch((err) => {
        wedgedErr = err;
    });
    await flush();
    sidecar.emitPush({
        method: "session.renamed",
        workspace: "/workspace/a",
        session: "s-wedged",
        params: { name: "Placeholder" },
    });
    sidecar.emitPush({
        method: "session.event",
        workspace: "/workspace/a",
        session: "s-wedged",
        sessionKind: "subagent",
        seq: 1,
        params: { event: { type: "run_start" } },
    });
    sidecar.emitPush({
        method: "session.event",
        workspace: "/workspace/a",
        session: "s-wedged",
        seq: 2,
        params: { event: { type: "queue_update" } },
    });
    await flush();
    t.mock.timers.tick(1_000_000);
    await wedgedWatched;
    assert.match(
        String(wedgedErr),
        /RPC timeout after 1000000ms: session\.prompt/,
        "unrelated pushes must not disarm an unacknowledged prompt timeout",
    );

    // Belt and braces: the classification itself is the contract.
    assert.ok(!FAST_RPC_METHODS.has("session.prompt"), "prompt must not be fast-tier");
    assert.ok(UNBOUNDED_RPC_METHODS.has("session.prompt"), "prompt must be unbounded-tier");
    assert.ok(FAST_RPC_METHODS.has("session.list"), "session.list must be fast-tier");

    await client.dispose();
    await pending.catch(() => {});
});

test("a wedged IPC send still rejects even if the response timer was disarmed", async (t) => {
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    t.mock.timers.enable({ apis: ["setTimeout"] });

    // Wedge sidecar.send after initialize completes.
    sidecar.send = () => new Promise<void>(() => {});

    const pending = client.call(asWorkspaceId("/workspace/a"), "session.prompt", {
        workspace: "/workspace/a",
        sessionId: "s-ipc-wedged",
    });
    let err: unknown;
    const watched = pending.catch((reason) => {
        err = reason;
    });
    await flush();

    // Disarm the response timeout via a main run_start push while send() is still hung.
    sidecar.emitPush({
        method: "session.event",
        workspace: "/workspace/a",
        session: "s-ipc-wedged",
        seq: 1,
        params: { event: { type: "run_start" } },
    });
    await flush();

    t.mock.timers.tick(1_000_000);
    await watched;
    assert.match(
        String(err),
        /RPC send timeout after 1000000ms: session\.prompt/,
        "IPC send timeout must independently reject pending",
    );
    await client.dispose();
});

test("an explicit rpcTimeoutMs overrides the fast tier in both directions", async () => {
    // Callers that pass an explicit bound get exactly that bound. The existing
    // suite relies on this (several tests pass 50ms and expect it to apply to
    // session.list, which is fast-tier), and a caller asking for a tighter
    // bound must not be handed the looser 15s one.
    const sidecar = new FakeSidecarClient();
    const client = new TacoClient({ sidecar, rpcTimeoutMs: 50 });
    await client.start(asWorkspaceId("/workspace/a"));

    // assert.rejects awaits the promise itself — attaching the handler up front
    // matters here: the rejection fires at 50ms, so any intervening `sleep`
    // would leave it briefly unhandled and the test runner fails the file.
    await assert.rejects(
        client.call(asWorkspaceId("/workspace/a"), "session.list", { workspace: "/workspace/a" }),
        /RPC timeout after 50ms: session\.list/,
    );
    await client.dispose();
});

test("independent desktop clients never reuse a command id in the same millisecond", async (t) => {
    t.mock.method(Date, "now", () => 123456789);
    const sidecars = [new FakeSidecarClient(), new FakeSidecarClient()];
    const clients = sidecars.map((sidecar) => new TacoClient({ sidecar, rpcTimeoutMs: 500 }));
    const cwd = asWorkspaceId("/shared-workspace");
    try {
        await Promise.all(clients.map((client) => client.start(cwd)));
        const pending = clients.map((client) => client.call(cwd, "workspace.ensure", { cwd }));
        await flush();
        const ids = sidecars.map((sidecar) => sidecar.lastNonInitializeId());
        for (const [index, sidecar] of sidecars.entries()) {
            const id = ids[index];
            assert.ok(id);
            sidecar.emitResponse(id, true, { result: { cwd } });
        }
        await Promise.all(pending);
        assert.notEqual(ids[0], ids[1]);
    } finally {
        await Promise.all(clients.map((client) => client.dispose()));
    }
});

test("work controls retain their attempt identity through process routing", async () => {
    const sidecar = new FakeSidecarClient();
    sidecar.methods.push("work.cancel", "work.delete");
    const client = new TacoClient({ sidecar });
    await client.start(asWorkspaceId("/workspace/a"));
    const cancel = client.workCancel({ workId: "w-1", attemptId: "attempt-visible" });
    await flush();
    const cancelFrame = sidecar.sent.at(-1)?.frame;
    assert.equal(cancelFrame?.method, "work.cancel");
    assert.deepEqual(cancelFrame?.params, { workId: "w-1", attemptId: "attempt-visible" });
    sidecar.emitResponse(cancelFrame?.id as string, true, {
        result: { outcome: "accepted", newlyRequested: false },
    });
    assert.deepEqual(await cancel, { outcome: "accepted", newlyRequested: false });
    const deletion = client.workDelete({ workId: "w-1" });
    await flush();
    const deleteFrame = sidecar.sent.at(-1)?.frame;
    assert.equal(deleteFrame?.method, "work.delete");
    assert.deepEqual(deleteFrame?.params, { workId: "w-1" });
    assert.equal((deleteFrame?.params as Record<string, unknown>).workspace, undefined);
    sidecar.emitResponse(deleteFrame?.id as string, true, { result: { outcome: "deleted" } });
    assert.deepEqual(await deletion, { outcome: "deleted" });
    await client.dispose();
});

test("server method capabilities follow the current initialized connection", async () => {
    const sidecar = new FakeSidecarClient();
    sidecar.methods.push("work.cancel");
    const client = new TacoClient({ sidecar });
    assert.equal(client.getServerCapabilities(), undefined);
    await client.start(asWorkspaceId("/workspace/a"));
    assert.ok(client.getServerCapabilities()?.methods.includes("work.cancel"));
    await client.dispose();
    assert.equal(client.getServerCapabilities(), undefined);
    sidecar.methods = ["initialize", "work.delete"];
    await client.start(asWorkspaceId("/workspace/a"));
    assert.equal(client.getServerCapabilities()?.methods.includes("work.cancel"), false);
    assert.equal(client.getServerCapabilities()?.methods.includes("work.delete"), true);
    await client.dispose();
});
