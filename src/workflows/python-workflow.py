"""Trusted macOS bootstrap. No workflow bytes are read until containment is active."""
import base64
import contextlib
import ctypes
import errno
import json
import math  # Preload for workflows before all filesystem access is denied.
import os
import re
import resource
import sys

FRAME = 32 * 1024
SOURCE = 8 * 1024
INPUT = 2 * 1024
TASK = 4 * 1024
CALLS = 8
BATCH = 3
PACKET = 64 * 1024
PACKET_CHUNK = 12 * 1024
PACKET_RESULT = 2048


def contain():
    if sys.platform != "darwin" or not sys.flags.isolated or not sys.flags.no_site:
        raise RuntimeError("Unsupported bootstrap environment")
    lib = ctypes.CDLL("/usr/lib/libsandbox.1.dylib")
    init = lib.sandbox_init
    init.argtypes = [ctypes.c_char_p, ctypes.c_uint64, ctypes.POINTER(ctypes.c_char_p)]
    init.restype = ctypes.c_int

    # Close even unexpected descriptors inherited from the host. The listing's
    # own descriptor may be gone by the time close() runs.
    for entry in os.listdir("/dev/fd"):
        fd = int(entry)
        if fd >= 3:
            try:
                os.close(fd)
            except OSError as err:
                if err.errno != errno.EBADF:
                    raise
    def cap(kind, ceiling):
        soft, hard = resource.getrlimit(kind)
        limit = min([ceiling] + [value for value in (soft, hard) if value != resource.RLIM_INFINITY])
        resource.setrlimit(kind, (limit, limit))

    for kind, ceiling in ((resource.RLIMIT_CPU, 5), (resource.RLIMIT_NOFILE, 32), (resource.RLIMIT_NPROC, 0),
                          (resource.RLIMIT_FSIZE, 0), (resource.RLIMIT_CORE, 0)):
        cap(kind, ceiling)
    # Darwin can reject RLIMIT_AS even when reporting an unlimited value.
    # Bound CPU and wall time regardless; address space is best effort.
    try:
        cap(resource.RLIMIT_AS, 512 * 1024 * 1024)
    except ValueError:
        pass
    # Already-loaded modules (e.g. math, json, re) remain usable. Do not
    # search module paths, even if the runtime previously populated them.
    sys.path.clear()
    error = ctypes.c_char_p()
    if init(b"(version 1) (deny default)", 0, ctypes.byref(error)) != 0:
        raise RuntimeError("Cannot establish Python workflow sandbox")


def text(value, limit):
    return isinstance(value, str) and "\0" not in value and len(value.encode("utf-8")) <= limit


def worker():
    reader, writer = sys.stdin.buffer, sys.stdout.buffer

    def receive(kind, *fields):
        line = reader.readline(FRAME + 1)
        if len(line) > FRAME or not line.endswith(b"\n"):
            raise ValueError("Invalid Python workflow frame")
        msg = json.loads(line.decode("utf-8"))
        keys = {"kind", *fields}
        if isinstance(msg, dict) and kind == "start" and "packetBytes" in msg:
            keys.add("packetBytes")
        if not isinstance(msg, dict) or msg.keys() != keys or msg["kind"] != kind:
            raise ValueError("Unexpected Python workflow frame")
        return msg

    def send(msg, limit=FRAME):
        line = (json.dumps(msg, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")
        if len(line) > limit:
            raise ValueError("Oversized Python workflow frame")
        writer.write(line)
        writer.flush()

    contain()
    send({"kind": "ready", "version": 2})
    start = receive("start", "source", "input")
    source = base64.b64decode(start["source"], validate=True)
    if not 0 < len(source) <= SOURCE or not text(start["input"], INPUT):
        raise ValueError("Invalid Python workflow input")

    packet = None
    if "packetBytes" in start:
        size = start["packetBytes"]
        if type(size) is not int or not 0 <= size <= PACKET:
            raise ValueError("Invalid packet length")
        data = bytearray()
        while len(data) < size:
            chunk = base64.b64decode(receive("packet", "data")["data"], validate=True)
            if len(chunk) != min(PACKET_CHUNK, size - len(data)):
                raise ValueError("Invalid packet chunk")
            data.extend(chunk)
        packet = data.decode("utf-8")

    calls = 0

    def entry(call_id, role, task):
        if packet is not None:
            raise ValueError("Role calls are unavailable in packet mode")
        if (call_id > CALLS or not isinstance(role, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,47}", role)
                or not text(task, TASK) or not task.strip()):
            raise ValueError("Invalid Python workflow call")
        return {"id": call_id, "role": role, "task": task}

    def receipt(call_id):
        response = receive("result", "id", "result")
        if type(response["id"]) is not int or response["id"] != call_id:
            raise ValueError("Unexpected Python workflow response")
        return response["result"]

    def run(role, task):
        """Send a serial RPC to a role explicitly authorized by the host."""
        nonlocal calls
        call = entry(calls + 1, role, task)
        send({"kind": "call", **call})
        calls += 1
        return receipt(calls)

    def run_many(items):
        """Send a bounded batch and receive one receipt per input, in input order."""
        nonlocal calls
        if (type(items) not in (list, tuple) or not 1 <= len(items) <= BATCH
                or calls + len(items) > CALLS):
            raise ValueError("Invalid Python workflow batch")
        entries = []
        for index, item in enumerate(items, 1):
            if type(item) not in (list, tuple) or len(item) != 2:
                raise ValueError("Expected (role, task) in Python workflow batch")
            entries.append(entry(calls + index, *item))
        send({"kind": "batch", "calls": entries})
        calls += len(entries)
        return [receipt(call["id"]) for call in entries]

    # Compile the exact UTF-8 text reviewed by the user; encoding cookies do
    # not reinterpret it. Do not pass the project path to the worker.
    try:
        code = compile(source.decode("utf-8"), "<approved-workflow>", "exec", dont_inherit=True)
    except SyntaxError as error:
        location = {"line": error.lineno} if type(error.lineno) is int and 1 <= error.lineno <= SOURCE + 1 else {}
        send({"kind": "setup_error", "code": "syntax_error", **location})
        return
    namespace = {"__name__": "__workflow__", "run": run, "run_many": run_many}
    with contextlib.redirect_stdout(sys.stderr):
        exec(code, namespace)
        main = namespace.get("main")
        if not callable(main):
            send({"kind": "setup_error", "code": "missing_main"})
            return
        result = main(start["input"]) if packet is None else main(start["input"], packet)
    # Count the compact UTF-8 JSON value only, excluding the fixed envelope.
    limit = FRAME if packet is None else PACKET_RESULT + len(b'{"kind":"done","result":}\n')
    send({"kind": "done", "result": result}, limit)


if __name__ == "__main__":
    # SystemExit(0) from project code must not masquerade as clean completion.
    try:
        worker()
    except BaseException:
        sys.exit(1)
