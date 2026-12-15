import assert from "node:assert/strict";
import { it } from "node:test";
import type { PermissionOption, ToolKind } from "@agentclientprotocol/sdk";
import {
    permissionAllows,
    resolvePermissionOutcome,
} from "../../src/runtime/subagent/acp/acpProfile.ts";

const READ_KINDS: ToolKind[] = ["read", "search", "fetch", "think"];
const WRITE_KINDS: ToolKind[] = ["edit", "move", "delete", "other"];

it("read-only profile allows read kinds and denies writes", () => {
    for (const kind of READ_KINDS) {
        assert.equal(permissionAllows("read-only", kind), true, `${kind} should be allowed`);
    }
    for (const kind of WRITE_KINDS) {
        assert.equal(permissionAllows("read-only", kind), false, `${kind} should be denied`);
    }
});

it("workspace-write profile allows reads and writes alike", () => {
    for (const kind of [...READ_KINDS, ...WRITE_KINDS]) {
        assert.equal(permissionAllows("workspace-write", kind), true, `${kind} should be allowed`);
    }
});

it("danger-full-access allows everything", () => {
    for (const kind of [...READ_KINDS, ...WRITE_KINDS]) {
        assert.equal(
            permissionAllows("danger-full-access", kind),
            true,
            `${kind} should be allowed`,
        );
    }
});

it("fails closed on absent kind except under danger-full-access", () => {
    assert.equal(permissionAllows("read-only", undefined), false);
    assert.equal(permissionAllows("read-only", null), false);
    assert.equal(permissionAllows("workspace-write", undefined), false);
    assert.equal(permissionAllows("workspace-write", null), false);
    assert.equal(permissionAllows("danger-full-access", undefined), true);
});

const options = (...kinds: PermissionOption["kind"][]): PermissionOption[] =>
    kinds.map((kind, index) => ({ optionId: `opt-${index}`, name: kind, kind }));

it("selects the allow option when the profile allows the call", () => {
    assert.deepEqual(resolvePermissionOutcome(options("allow_once", "reject_once"), true), {
        outcome: "selected",
        optionId: "opt-0",
    });
});

it("selects the reject option when the profile denies the call", () => {
    assert.deepEqual(resolvePermissionOutcome(options("allow_once", "reject_once"), false), {
        outcome: "selected",
        optionId: "opt-1",
    });
});

it("cancels rather than upgrading when the offered options lack the decision", () => {
    // Allowing but only a reject is offered: never pick a mismatched option.
    assert.deepEqual(resolvePermissionOutcome(options("reject_once", "reject_always"), false), {
        outcome: "selected",
        optionId: "opt-0",
    });
    assert.deepEqual(resolvePermissionOutcome(options("reject_once"), true), {
        outcome: "cancelled",
    });
    // allow_always is not a substitute for allow_once: only the exact kind matches.
    assert.deepEqual(resolvePermissionOutcome(options("allow_always"), true), {
        outcome: "cancelled",
    });
    assert.deepEqual(resolvePermissionOutcome([], true), { outcome: "cancelled" });
});
