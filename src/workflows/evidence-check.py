"""Compare caller-selected scalar fields in a captured JSON packet."""
import json
import re


_SAFE = (1 << 53) - 1
_MAX_BYTES = 64 * 1024
_MAX_DEPTH = 64  # Number of enclosing arrays/objects, counting the root.


def _integer(token):
    # Do not let Python's integer conversion limit invalidate unrelated fields.
    if len(token.lstrip('-')) <= 16:
        value = int(token)
        if -_SAFE <= value <= _SAFE:
            return value
    return None  # Like null and fractions, this cannot participate in a check.


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate_key')
        result[key] = value
    return result


def _invalid_constant(token):
    raise ValueError('invalid_number')


def _decode(text):
    return json.loads(text, object_pairs_hook=_object, parse_int=_integer,
                      parse_float=lambda token: None, parse_constant=_invalid_constant)


def _checks(text):
    if not isinstance(text, str):
        raise ValueError('invalid_spec')
    spec = _decode(text)
    if not isinstance(spec, dict) or spec.keys() != {'checks'}:
        raise ValueError('invalid_spec')
    checks = spec['checks']
    if not isinstance(checks, list) or not 1 <= len(checks) <= 8:
        raise ValueError('invalid_spec')
    ids = set()
    for check in checks:
        if not isinstance(check, dict) or check.keys() != {'id', 'path', 'equals'}:
            raise ValueError('invalid_spec')
        label, path, expected = check['id'], check['path'], check['equals']
        if (not isinstance(label, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,48}', label)
                or label in ids or not isinstance(path, list) or not 1 <= len(path) <= 8
                or not all((type(p) is int and p >= 0) or (isinstance(p, str) and len(p) <= 64)
                           for p in path)
                or type(expected) not in (str, bool, int)
                or (isinstance(expected, str) and len(expected) > 128)):
            raise ValueError('invalid_spec')
        ids.add(label)
    return checks


def _depth_ok(value, depth=0):
    if not isinstance(value, (dict, list)):
        return True
    children = value.values() if isinstance(value, dict) else value
    return depth < _MAX_DEPTH and all(_depth_ok(child, depth + 1) for child in children)


def _compare(check, value):
    result = {'id': check['id'], 'state': 'unverified'}
    for part in check['path']:
        if isinstance(part, str):
            exists = isinstance(value, dict) and part in value
        else:
            exists = isinstance(value, list) and part < len(value)
        if not exists:
            result['reason'] = 'unresolved_path'
            return result
        value = value[part]
    if type(value) not in (str, bool, int):
        result['reason'] = 'unsupported_value'
    else:
        expected = check['equals']
        equal = type(expected) is type(value) and expected == value
        result['state'] = 'matched' if equal else 'mismatch'
    return result


def main(input, packet):
    try:
        checks = _checks(input)
    except (ValueError, RecursionError):
        return {'outcome': 'unverified', 'checks': []}

    try:
        if (not isinstance(packet, str) or len(packet) > _MAX_BYTES
                or len(packet.encode('utf-8')) > _MAX_BYTES):
            raise ValueError('invalid_packet')
        value = _decode(packet)
        if not _depth_ok(value):
            raise ValueError('invalid_packet')
    except (ValueError, RecursionError):
        return {'outcome': 'unverified', 'checks': [
            {'id': c['id'], 'state': 'unverified', 'reason': 'invalid_packet'} for c in checks]}

    results = [_compare(c, value) for c in checks]
    states = {r['state'] for r in results}
    outcome = 'mismatch' if 'mismatch' in states else 'matched' if states == {'matched'} else 'unverified'
    return {'outcome': outcome, 'checks': results}
