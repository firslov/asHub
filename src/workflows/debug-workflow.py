"""Bundled asHub QA workflow. Only the host can perform stages or authorize work."""
import json
import sys


PARALLEL = 4
FINDINGS_PER_SCOPE = 4
FIXES_PER_ROUND = 8
FINDINGS_PER_VERIFY = 4
BATCH_VERIFY_START = 100  # Disjoint from legacy per-finding checkpoint IDs.
MAX_FRAME = 131072


def receive():
    line = sys.stdin.buffer.readline(MAX_FRAME + 1)
    if not line or len(line) > MAX_FRAME or not line.endswith(b"\n"):
        raise ValueError("missing or oversized frame")
    value = json.loads(line)
    if type(value) is not dict:
        raise ValueError("expected an object")
    return value


def serialize(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), allow_nan=False)


def send(value):
    line = serialize(value)
    if len(line) >= MAX_FRAME:
        raise ValueError("oversized frame")
    print(line, flush=True)


def fields(value, expected):
    if type(value) is not dict or set(value) != set(expected):
        raise ValueError("unexpected fields")
    return value


def text(value, maximum):
    if type(value) is not str or not value.strip() or len(value) > maximum:
        raise ValueError("invalid text")
    return value.strip()


def boolean(value):
    if type(value) is not bool:
        raise ValueError("expected a boolean")
    return value


def stages(round_no, phase, inputs, start=0):
    """Refill on each correlated reply and return results in input order."""
    output = [None] * len(inputs)
    pending = {}
    next_index = 0
    limit = PARALLEL if phase in ("scan", "verify") else 1
    while next_index < len(inputs) or pending:
        while next_index < len(inputs) and len(pending) < limit:
            step_id = f"{round_no}:{phase}:{start + next_index}"
            pending[step_id] = next_index
            send({"kind": "stage", "id": step_id, "phase": phase, "round": round_no,
                  "input": inputs[next_index]})
            next_index += 1
        reply = fields(receive(), ("kind", "id", "value"))
        if reply["kind"] != "result" or type(reply["id"]) is not str or reply["id"] not in pending:
            raise ValueError("unexpected stage reply")
        output[pending.pop(reply["id"])] = reply["value"]
    return output


def result(status, round_no, reason=None):
    outcome = {"status": status, "rounds": round_no}
    if reason:
        outcome["reason"] = reason
    send({"kind": "done", "result": outcome})


def finding_list(value):
    findings = fields(value, ("findings",))["findings"]
    if type(findings) is not list or len(findings) > FINDINGS_PER_SCOPE:
        raise ValueError("invalid finding list")
    for item in findings:
        item = fields(item, ("path", "summary", "evidence"))
        yield dict(path=text(item["path"], 1024), summary=text(item["summary"], 1000),
                   evidence=text(item["evidence"], 3000))


def verification(candidates, goal, round_no, legacy):
    if legacy:
        replies = stages(round_no, "verify", [dict(goal=goal, finding=item) for item in candidates])
        return [fields(reply, ("confirmed", "evidence")) for reply in replies]

    # Group by the exact file the verifier is permitted to inspect. Keep each
    # candidate's own evidence and original index, including across groups.
    by_path = {}
    for i, item in enumerate(candidates):
        by_path.setdefault(item["path"], []).append(dict(id=f"f{i}", **item))
    inputs = []
    for findings in by_path.values():
        batch = []
        for finding in findings:
            combined = batch + [finding]
            # Leave room for the stage envelope even for highly escaped text.
            if batch and (len(combined) > FINDINGS_PER_VERIFY or
                          len(serialize(dict(goal=goal, findings=combined))) > MAX_FRAME - 128):
                inputs.append(dict(goal=goal, findings=batch))
                batch = []
            batch.append(finding)
        inputs.append(dict(goal=goal, findings=batch))

    replies = stages(round_no, "verify", inputs, start=BATCH_VERIFY_START)
    by_id = {}
    for batch, reply in zip(inputs, replies):
        expected = {item["id"] for item in batch["findings"]}
        verdicts = fields(reply, ("verdicts",))["verdicts"]
        if type(verdicts) is not list or len(verdicts) != len(expected):
            raise ValueError("invalid verification verdict list")
        for verdict in verdicts:
            verdict = fields(verdict, ("id", "confirmed", "evidence"))
            fid = verdict["id"]
            if type(fid) is not str or fid not in expected:
                raise ValueError("unknown or duplicate verification id")
            expected.remove(fid)
            by_id[fid] = verdict
    return [by_id[f"f{i}"] for i in range(len(candidates))]


def main():
    first = receive()
    fields(first, ("kind", "input", "legacyVerify") if "legacyVerify" in first else ("kind", "input"))
    if first["kind"] != "start":
        raise ValueError("expected start")
    legacy = boolean(first.get("legacyVerify", False))
    cfg = fields(first["input"], ("goal", "scopes", "maxRounds"))
    goal, scopes, max_rounds = text(cfg["goal"], 4096), cfg["scopes"], cfg["maxRounds"]
    if type(scopes) is not list or not 1 <= len(scopes) <= 4 or type(max_rounds) is not int or not 1 <= max_rounds <= 3:
        raise ValueError("invalid workflow bounds")
    scopes = [text(scope, 1024) for scope in scopes]
    if len(set(scopes)) != len(scopes):
        raise ValueError("duplicate scopes")

    scan_scopes = scopes
    for round_no in range(1, max_rounds + 1):
        unique = {}
        for reply in stages(round_no, "scan", [dict(goal=goal, scope=scope) for scope in scan_scopes]):
            for item in finding_list(reply):
                key = (item["path"], " ".join(item["summary"].split()).casefold())
                unique.setdefault(key, item)

        candidates = list(unique.values())
        verdicts = verification(candidates, goal, round_no, legacy)
        confirmed = []
        for item, verdict in zip(candidates, verdicts):
            evidence = text(verdict["evidence"], 3000)
            if boolean(verdict["confirmed"]):
                confirmed.append({**item, "evidence": evidence})
        if len(confirmed) > FIXES_PER_ROUND:
            return result("unresolved", round_no, "too many confirmed findings for the approved round")

        for i, item in enumerate(confirmed):
            fix, = stages(round_no, "fix", [dict(goal=goal, finding=item)], start=i)
            fix = fields(fix, ("fixed", "summary"))
            text(fix["summary"], 3000)
            if not boolean(fix["fixed"]):
                return result("unresolved", round_no, "a confirmed finding was not fixed")

        test, = stages(round_no, "test", [dict(goal=goal)])
        test = fields(test, ("passed", "summary"))
        text(test["summary"], 3000)
        if not boolean(test["passed"]):
            return result("unresolved", round_no, "regression tests failed")
        if not confirmed:
            return result("clean", round_no)
        # The host confines repairs to these files. Recheck each changed file
        # once, and still run the complete approved regression list.
        scan_scopes = list(dict.fromkeys(item["path"] for item in confirmed))

    result("unresolved", max_rounds, "round limit reached before an independent recheck")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, OSError):
        print("Invalid or interrupted workflow exchange.", file=sys.stderr)
        sys.exit(1)
