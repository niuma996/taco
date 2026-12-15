/** One connect attempt against the NDJSON socket. The two wait loops in the
 *  CLI differ in retry interval, deadline semantics, and timeout text, so
 *  only the attempt itself is shared. */

import { connect } from "node:net";

/** Resolve once the socket accepts the connection (and close it), reject with
 *  the connect error otherwise. The socket is only destroyed on success — a
 *  failed attempt leaves it to the caller's retry policy. */
export function attemptSocketConnect(path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const sock = connect(path);
        sock.once("connect", () => {
            sock.destroy();
            resolve();
        });
        sock.once("error", reject);
    });
}
