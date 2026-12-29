#!/usr/bin/env python3
"""
taco_client.py — Zero-dependency taco-sidecar client in Python.

Demonstrates the NDJSON JSON-RPC 2.0 over stdio protocol with a real
`taco-sidecar` process.  No npm/node required to read this file; the protocol
is plain JSON.

Usage:
    python3 taco_client.py [cwd]

Locating the sidecar (in priority order):
  - $TACO_SIDECAR_CMD [+ $TACO_SIDECAR_ARGS] (split on whitespace; relative paths
    resolve from the directory you launch this script in)
  - `taco-sidecar` on PATH (e.g. `npm i -g @taco-ai/sidecar@^0.5.6`)
For a monorepo dev run, point $TACO_SIDECAR_CMD at `tsx` and
$TACO_SIDECAR_ARGS at `packages/sidecar/src/index.ts`.

This demo runs two real LLM turns (initialPrompt + session.prompt), so it needs
a working model provider. By default it uses a throwaway $TACO_HOME so it never
touches your real sessions or connects configured IM channels; provide model
credentials via env (e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY). Set $TACO_HOME
explicitly if you want to reuse an existing configured home.

Wire flow (protocol 3.0, JSON-RPC 2.0):
    spawn sidecar
    → send initialize { protocolVersion: { major: 3, minor: 0 } }     [MANDATORY]
    → await initialize response (carries serverVersion / pid / instanceId)
    → call workspace.list, session.create, session.prompt, ...
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid


def send(writer, method: str, params: dict | None = None) -> str:
    """Write a JSON-RPC 2.0 NDJSON request frame; return the request id."""
    req_id = str(uuid.uuid4())
    frame: dict[str, object] = {"jsonrpc": "2.0", "id": req_id, "method": method}
    if params is not None:
        frame["params"] = params
    writer.write(json.dumps(frame) + "\n")
    writer.flush()
    return req_id


def is_ok(resp: dict) -> bool:
    """Return True when a JSON-RPC 2.0 response carries `result` and no `error`."""
    return "result" in resp and "error" not in resp


def read_frame(fd) -> dict:
    """Read one NDJSON line, skipping empty/whitespace-only lines."""
    for line in fd:
        line = line.strip()
        if line:
            return json.loads(line)
    raise EOFError("sidecar closed stdout")


def read_response(fd, req_id: str) -> dict:
    """Read frames until the JSON-RPC 2.0 response matching `req_id` arrives.

    A response frame carries matching `id` and either `result` or `error`.
    Anything else is a server push notification (session.event, tasks.updated,
    ...) that may interleave with a long-running RPC — print it and keep
    reading.
    """
    while True:
        frame = read_frame(fd)
        if frame.get("id") == req_id and ("result" in frame or "error" in frame):
            return frame
        # push notification (no id-matched pending request)
        method = frame.get("method")
        if method == "session.event":
            params = frame.get("params") or {}
            event = params.get("event") or {}
            print(f"[python-cli] session.event ← {event.get('type', '?')}")
        else:
            print(f"[python-cli] push ← {method}")


def check_ok(resp: dict, label: str) -> dict:
    if not is_ok(resp):
        raise RuntimeError(f"{label} failed: {json.dumps(resp.get('error'), ensure_ascii=False)}")
    return resp["result"]


def main() -> None:
    cwd = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.getcwd())
    cmd = os.environ.get("TACO_SIDECAR_CMD", "taco-sidecar").split()
    if os.environ.get("TACO_SIDECAR_ARGS"):
        cmd += os.environ["TACO_SIDECAR_ARGS"].split()

    env = dict(os.environ)
    temp_home = None
    if not env.get("TACO_HOME"):
        temp_home = tempfile.mkdtemp(prefix="taco-python-demo-")
        env["TACO_HOME"] = temp_home
        env["TACO_SESSIONS_ROOT"] = os.path.join(temp_home, "sessions")

    print(f"[python-cli] Starting taco-sidecar (workspace={cwd}, TACO_HOME={env['TACO_HOME']})…")
    # Child inherits the launch directory so relative TACO_SIDECAR_ARGS work; `cwd`
    # is only used as the workspace argument in RPCs. stderr goes to a temp file
    # rather than a PIPE so verbose logs can never fill the pipe and deadlock us.
    err_log = tempfile.TemporaryFile(mode="w+t", encoding="utf-8")
    proc = None
    exit_code = 0
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=err_log,
            env=env,
            text=True,
        )
        # ── 1. Initialize (mandatory handshake in protocol 3.0) ────────
        # Without this step every subsequent RPC would be rejected with
        # `not_initialized`. The response carries serverVersion / pid /
        # instanceId.
        #
        # `minor: 0` is deliberate: the server accepts a client whose major
        # matches and whose minor is <= its own, so 3.0 works against every
        # 3.x sidecar. A higher minor would be rejected by an older sidecar.
        init_req = send(
            proc.stdin,
            "initialize",
            {
                "protocolVersion": {"major": 3, "minor": 0},
                "clientCapabilities": {},
            },
        )
        init_result = check_ok(read_response(proc.stdout, init_req), "initialize")
        server_caps = init_result.get("serverCapabilities", {})
        print(
            f"[python-cli] initialize OK: server={init_result['serverVersion']}, "
            f"protocol={init_result['protocolVersion']}, "
            f"pid={init_result.get('pid')}, "
            f"instanceId={init_result.get('instanceId')}, "
            f"methods={len(server_caps.get('methods', []))}"
        )

        # ── 2. List workspaces (no-params RPC: omit `params` in 3.0) ───
        result = check_ok(read_response(proc.stdout, send(proc.stdin, "workspace.list")), "workspace.list")
        print(f"[python-cli] workspace.list: {len(result)} workspace(s)")

        # ── 3. Create a session ─────────────────────────────────────────
        # session.create requires `workspace` (the cwd). Passing `initialPrompt`
        # both attaches the session and runs the first turn; without it the session
        # is created but not attached, and a later session.prompt would fail with
        # `invalid_state`.
        result = check_ok(
            read_response(
                proc.stdout,
                send(
                    proc.stdin,
                    "session.create",
                    {"workspace": cwd, "initialPrompt": "hello"},
                ),
            ),
            "session.create",
        )
        session_id = result["sessionId"]
        print(f"[python-cli] session.create: sessionId={session_id}")

        # ── 4. Prompt on the attached session ──────────────────────────
        # session.prompt is a long-running RPC; the server pushes session.event
        # frames before responding. read_response() prints those pushes and returns
        # only when the id-matched response arrives.
        req_id = send(
            proc.stdin,
            "session.prompt",
            {"workspace": cwd, "sessionId": session_id, "text": "echo ping"},
        )
        print("[python-cli] Waiting for session.prompt response…")
        result = check_ok(read_response(proc.stdout, req_id), "session.prompt")
        print(f"[python-cli] session.prompt result: {result}")
        print("[python-cli] done.")
    except Exception as exc:
        exit_code = 1
        print(f"[python-cli] failed: {exc}", file=sys.stderr)
        err_log.flush()
        err_log.seek(0)
        tail = err_log.read().splitlines()[-15:]
        if tail:
            print("[python-cli] sidecar stderr (last lines):", file=sys.stderr)
            for line in tail:
                print(f"  {line}", file=sys.stderr)
    finally:
        if proc is not None:
            try:
                proc.stdin.close()
            except OSError:
                pass
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        err_log.close()
        if temp_home:
            shutil.rmtree(temp_home, ignore_errors=True)

    if exit_code:
        sys.exit(exit_code)


if __name__ == "__main__":
    main()
