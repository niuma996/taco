import { ErrorCodes, type SessionId } from "@taco-ai/protocol";
import { DomainError } from "../../lib/domainError.ts";

/**
 * Thrown when a session id resolves to nothing. A distinct class so the RPC
 * layer can answer `not_found` — the desktop prunes a sidebar row on that code
 * alone, so it must mean "resolved against the list and absent", never a
 * transient failure that normalizes to `internal`.
 */
export class SessionNotFoundError extends DomainError {
    constructor(readonly sessionId: SessionId) {
        super(ErrorCodes.NotFound, `session not found: ${sessionId}`);
    }
}
