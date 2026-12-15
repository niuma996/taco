import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ErrorCodes } from "@taco-ai/protocol";
import { DomainError, domainError } from "../../src/lib/domainError.ts";

describe("DomainError", () => {
    it("carries the wired code, message and data", () => {
        class SampleError extends DomainError {}
        const error = new SampleError(ErrorCodes.NotFound, "missing", { id: "x" });
        assert.ok(error instanceof DomainError);
        assert.equal(error.rpcCode, ErrorCodes.NotFound);
        assert.equal(error.message, "missing");
        assert.deepEqual(error.data, { id: "x" });
        assert.equal(error.name, "SampleError");
    });

    it("factories pin the expected wire codes", () => {
        assert.equal(domainError.notFound("x").rpcCode, ErrorCodes.NotFound);
        assert.equal(domainError.invalidParams("x").rpcCode, ErrorCodes.InvalidParams);
        assert.equal(domainError.conflict("x").rpcCode, ErrorCodes.IdConflict);
        assert.equal(domainError.invalidState("x").rpcCode, ErrorCodes.InvalidState);
    });
});
