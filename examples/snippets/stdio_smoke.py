"""stdio_smoke.py — minimal NDJSON JSON-RPC 2.0 stdio smoke test for taco-sidecar.

Drives a real sidecar through the protocol surface without touching
LLM state. Designed for CI smoke checks where spawning an LLM turn
would be wasteful and flaky.

Sequence:
  spawn sidecar (via $TACO_SIDECAR_CMD or PATH)
  → initialize (mandatory in protocol 3.0)
  → workspace.list
  → workspace.ensure
  → session.list
  → close stdin and wait for clean exit

Sidecar resolution follows the same rules as the full client:
  - $TACO_SIDECAR_CMD (split on whitespace) overrides PATH lookup
  - falls back to `taco-sidecar` on PATH

The sidecar runs against a throwaway $TACO_HOME: without it the smoke
run would read the real ~/.taco (IM channel credentials — the sidecar
would connect to the user's live channels) and write into the real
session store.

Usage:
    python3 examples/snippets/stdio_smoke.py [cwd]
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid


def send(writer, method: str, params=None) -> str:
    rid = str(uuid.uuid4())
    frame = {"jsonrpc": "2.0", "id": rid, "method": method}
    if params is not None:
        frame["params"] = params
    writer.write(json.dumps(frame) + "\n")
    writer.flush()
    return rid


def is_ok(frame: dict) -> bool:
    return "result" in frame and "error" not in frame


def read_response(fd, rid: str) -> dict:
    while True:
        line = fd.readline()
        if not line:
            raise EOFError("sidecar closed stdout")
        line = line.strip()
        if not line:
            continue
        frame = json.loads(line)
        if frame.get("id") == rid and ("result" in frame or "error" in frame):
            return frame


def main() -> int:
    cwd = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
    cmd = os.environ.get("TACO_SIDECAR_CMD", "taco-sidecar").split()
    if os.environ.get("TACO_SIDECAR_ARGS"):
        cmd += os.environ["TACO_SIDECAR_ARGS"].split()

    print(f"[stdio_smoke] spawn: {' '.join(cmd)} (workspace={cwd})")
    home = tempfile.mkdtemp(prefix="taco-smoke-home-")
    env = {
        **os.environ,
        "TACO_HOME": home,
        # TACO_SESSIONS_ROOT wins over the TACO_HOME-derived path, so pin it
        # too — a user-set value would otherwise write into the real store.
        "TACO_SESSIONS_ROOT": os.path.join(home, "sessions"),
    }
    print(f"[stdio_smoke] TACO_HOME: {home}")
    err_log = tempfile.TemporaryFile(mode="w+t", encoding="utf-8")
    proc = None
    try:
        # Child inherits the launch directory so relative TACO_SIDECAR_ARGS work
        # even when `[cwd]` (the workspace to probe) is a different directory.
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=err_log,
            env=env,
            text=True,
        )
        # `minor: 0` is the floor every 3.x server accepts: the server
        # rejects a client whose major differs or whose minor is newer
        # than its own.
        init = read_response(proc.stdout, send(proc.stdin, "initialize", {
            "protocolVersion": {"major": 3, "minor": 0},
            "clientCapabilities": {},
        }))
        assert is_ok(init), f"initialize failed: {init}"
        result = init["result"]
        print(
            f"[stdio_smoke] initialize: server={result['serverVersion']} "
            f"protocol={result['protocolVersion']['major']}.{result['protocolVersion']['minor']} "
            f"pid={result.get('pid')} instance={result.get('instanceId', '')[:8]}"
        )

        wl = read_response(proc.stdout, send(proc.stdin, "workspace.list"))
        assert is_ok(wl), f"workspace.list failed: {wl}"
        print(f"[stdio_smoke] workspace.list: {wl['result']}")

        we = read_response(proc.stdout, send(proc.stdin, "workspace.ensure", {"cwd": cwd}))
        assert is_ok(we), f"workspace.ensure failed: {we}"
        print(f"[stdio_smoke] workspace.ensure: cwd={we['result'].get('cwd')}")

        sl = read_response(proc.stdout, send(proc.stdin, "session.list", {"workspace": cwd}))
        assert is_ok(sl), f"session.list failed: {sl}"
        sessions = sl["result"].get("sessions", []) or []
        print(f"[stdio_smoke] session.list: {len(sessions)} session(s)")

        return 0
    except Exception as exc:
        print(f"[stdio_smoke] failed: {exc}", file=sys.stderr)
        return 1
    finally:
        if proc is not None:
            try:
                proc.stdin.close()
            except OSError:
                pass
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        err_log.flush()
        err_log.seek(0)
        err = err_log.read().strip()
        if err:
            print(f"[stdio_smoke] stderr: {err}")
        err_log.close()
        shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
