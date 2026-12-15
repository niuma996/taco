/**
 * DomainError — one wire-aware base for every error a handler may throw.
 *
 * Each subclass or factory pins the `RpcResponse.error.code` at construction,
 * so `normalizeError` needs a single `instanceof DomainError` branch instead
 * of importing every semantic error type. `rpcCode` stays a plain string
 * because the wire also carries non-`ErrorCodes` values such as `not_ready`
 * and `forbidden`.
 */

import { ErrorCodes } from "@taco-ai/protocol";

export class DomainError extends Error {
    constructor(
        public readonly rpcCode: string,
        message: string,
        public readonly data?: unknown,
    ) {
        super(message);
        this.name = new.target.name;
    }
}

export const domainError = {
    notFound: (message: string, data?: unknown) =>
        new DomainError(ErrorCodes.NotFound, message, data),
    invalidParams: (message: string, data?: unknown) =>
        new DomainError(ErrorCodes.InvalidParams, message, data),
    conflict: (message: string, data?: unknown) =>
        new DomainError(ErrorCodes.IdConflict, message, data),
    invalidState: (message: string, data?: unknown) =>
        new DomainError(ErrorCodes.InvalidState, message, data),
};
