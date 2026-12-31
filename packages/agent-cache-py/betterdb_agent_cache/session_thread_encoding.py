from __future__ import annotations

_ESCAPED_THREAD_MARKER = "@"


def encode_thread_id(thread_id: str) -> str:
    return thread_id.replace("%", "%25").replace(":", "%3A")


def thread_uses_escaped_segment(thread_id: str) -> bool:
    return ":" in thread_id or "%" in thread_id


def thread_id_segment(thread_id: str) -> str:
    if not thread_uses_escaped_segment(thread_id):
        return thread_id
    return f"{_ESCAPED_THREAD_MARKER}{encode_thread_id(thread_id)}"


def is_canonical_escaped_thread_segment(segment: str) -> bool:
    if not segment.startswith(_ESCAPED_THREAD_MARKER):
        return False
    return "%" in segment[len(_ESCAPED_THREAD_MARKER) :]


def decode_escaped_thread_segment(segment: str) -> str | None:
    if not is_canonical_escaped_thread_segment(segment):
        if segment.startswith(_ESCAPED_THREAD_MARKER):
            return None
        return segment
    from urllib.parse import unquote

    try:
        return unquote(segment[len(_ESCAPED_THREAD_MARKER) :])
    except Exception:
        return None


def legacy_thread_prefix(name: str, thread_id: str) -> str:
    return f"{name}:session:{thread_id}:"


def session_prefix_for_thread(name: str, thread_id: str) -> str:
    return f"{name}:session:{thread_id_segment(thread_id)}:"


_SESSION_MARKER = ":session:"


def _nested_child_segments_from_encoded_keys(
    keys: list[str], name: str, parent_thread_id: str
) -> set[str]:
    children: set[str] = set()
    parent_prefix = f"{parent_thread_id}:"
    session_at = f"{name}{_SESSION_MARKER}{_ESCAPED_THREAD_MARKER}"

    for key in keys:
        at = key.find(session_at)
        if at < 0:
            continue
        rest = key[at + len(session_at) :]
        colon = rest.find(":")
        if colon < 0:
            continue
        segment = f"{_ESCAPED_THREAD_MARKER}{rest[:colon]}"
        decoded = decode_escaped_thread_segment(segment)
        if decoded is None or not decoded.startswith(parent_prefix):
            continue
        remainder = decoded[len(parent_prefix) :]
        if not remainder:
            continue
        child_end = remainder.find(":")
        children.add(remainder[:child_end] if child_end >= 0 else remainder)
    return children


def _nested_child_segments_from_plain_reserved_tails(
    keys: list[str], name: str, parent_thread_id: str
) -> set[str]:
    children: set[str] = set()
    plain_prefix = f"{name}:session:{parent_thread_id}:"

    for key in keys:
        if not key.startswith(plain_prefix):
            continue
        tail = key[len(plain_prefix) :]
        colon = tail.find(":")
        if colon < 0:
            continue
        child = tail[:colon]
        if not thread_uses_escaped_segment(f"{parent_thread_id}:{child}"):
            continue
        rest = tail[colon + 1 :]
        if rest.startswith("checkpoint:") or rest.startswith("writes:") or rest == "__checkpoint_latest":
            children.add(child)
    return children


def nested_legacy_child_segments_in_batch(
    keys: list[str], name: str, parent_thread_id: str
) -> set[str]:
    if thread_uses_escaped_segment(parent_thread_id):
        return set()
    children = _nested_child_segments_from_encoded_keys(keys, name, parent_thread_id)
    children |= _nested_child_segments_from_plain_reserved_tails(keys, name, parent_thread_id)
    return children


def is_direct_legacy_field_key(
    key: str, name: str, thread_id: str, nested_children: set[str]
) -> bool:
    prefix = f"{name}:session:{thread_id}:"
    if not key.startswith(prefix):
        return False
    tail = key[len(prefix) :]
    if ":" not in tail:
        return True
    if tail.startswith("checkpoint:") or tail.startswith("writes:") or tail == "__checkpoint_latest":
        return True
    colon = tail.find(":")
    if colon >= 0 and tail[:colon] in nested_children:
        return False
    return True


def key_belongs_to_thread(
    key: str, name: str, thread_id: str, nested_children: set[str]
) -> bool:
    escaped_prefix = session_prefix_for_thread(name, thread_id)
    if key.startswith(escaped_prefix):
        if thread_uses_escaped_segment(thread_id):
            return True
        return is_direct_legacy_field_key(key, name, thread_id, nested_children)
    if thread_uses_escaped_segment(thread_id) and key.startswith(
        legacy_thread_prefix(name, thread_id)
    ):
        return True
    if not thread_uses_escaped_segment(thread_id) and is_direct_legacy_field_key(
        key, name, thread_id, nested_children
    ):
        return True
    return False


def field_scan_prefixes(name: str, thread_id: str, field_prefix: str) -> list[str]:
    prefixes = [f"{name}:session:{thread_id_segment(thread_id)}:{field_prefix}"]
    if thread_uses_escaped_segment(thread_id):
        prefixes.append(f"{name}:session:{thread_id}:{field_prefix}")
    return prefixes


def field_from_session_key(
    key: str, name: str, thread_id: str, nested_children: set[str]
) -> str | None:
    escaped_prefix = session_prefix_for_thread(name, thread_id)
    if key.startswith(escaped_prefix):
        return key[len(escaped_prefix) :]
    legacy_prefix = legacy_thread_prefix(name, thread_id)
    if key.startswith(legacy_prefix):
        return key[len(legacy_prefix) :]
    plain_prefix = f"{name}:session:{thread_id}:"
    if key.startswith(plain_prefix) and is_direct_legacy_field_key(
        key, name, thread_id, nested_children
    ):
        return key[len(plain_prefix) :]
    return None


def scan_patterns_for_thread(name: str, thread_id: str, escape_glob) -> list[str]:
    escaped_pattern = (
        f"{escape_glob(name)}:session:{escape_glob(thread_id_segment(thread_id))}:*"
    )
    if thread_uses_escaped_segment(thread_id):
        return [escaped_pattern, f"{escape_glob(name)}:session:{escape_glob(thread_id)}:*"]
    return [escaped_pattern]