"""LangGraph checkpoint saver adapter.

Implements LangGraph's ``BaseCheckpointSaver`` backed by the AgentCache
session tier. Works on vanilla Valkey 7+ — no modules, no RedisJSON, no
RediSearch required.

Storage layout in the session tier:
  ``{name}:session:{thread_id}:checkpoint:{checkpoint_id}`` = JSON envelope
  ``{name}:session:{thread_id}:__checkpoint_latest``        = JSON envelope (latest)
  ``{name}:session:{thread_id}:writes:{ckpt_id}|{task_id}|{channel}|{idx}`` = JSON envelope

A subgraph has its own ``checkpoint_ns``; its fields carry an ``ns:{quoted ns}|`` prefix, so
a subgraph never overwrites its parent's checkpoints. The root graph's fields have no prefix.

Checkpoints, metadata and writes go through the saver's ``serde`` (LangGraph's
``JsonPlusSerializer`` by default), base64-encoded inside the JSON envelope, so messages,
Pydantic models, dataclasses, interrupts, bytes and datetimes come back as they were stored.
Fields written by older versions hold plain JSON and are still read.

Known limitations:
  - The general ``alist()`` path loads all checkpoint data for a thread before
    filtering (via ``get_all()``), which refreshes TTL via the sliding window.
    For typical agent deployments this is fine; for threads with thousands of
    large checkpoints consider a dedicated Redis 8+ checkpoint backend.

Usage::

    from betterdb_agent_cache.adapters.langgraph import BetterDBSaver

    saver = BetterDBSaver(cache=agent_cache)
    graph = builder.compile(checkpointer=saver)
"""
from __future__ import annotations

import asyncio
import base64
import json
from datetime import datetime
from typing import TYPE_CHECKING, Any, AsyncIterator, Callable, Optional
from urllib.parse import quote, unquote


def _thread_and_ns(config: Any) -> tuple[str, str]:
    configurable = (config or {}).get("configurable") or {}
    return configurable.get("thread_id") or "", configurable.get("checkpoint_ns") or ""


def _stored_config(thread_id: str, ns: str, checkpoint_id: str | None) -> dict[str, Any]:
    """The identifying part of a RunnableConfig: all a checkpoint needs to be found again."""
    return {
        "configurable": {
            "thread_id": thread_id,
            "checkpoint_ns": ns,
            "checkpoint_id": checkpoint_id,
        }
    }

try:
    from langgraph.checkpoint.base import BaseCheckpointSaver, CheckpointTuple
    from langchain_core.runnables import RunnableConfig
    _LANGGRAPH_AVAILABLE = True
except ImportError:
    _LANGGRAPH_AVAILABLE = False
    BaseCheckpointSaver = object  # type: ignore[assignment,misc]
    CheckpointTuple = Any  # type: ignore[misc,assignment]
    RunnableConfig = Any  # type: ignore[misc,assignment]

try:
    from langgraph.checkpoint.base import WRITES_IDX_MAP
except ImportError:
    # The first langgraph-checkpoint 1.0 releases number every write by its position.
    WRITES_IDX_MAP = {}

try:
    from langgraph.checkpoint.base import get_checkpoint_metadata
except ImportError:
    # Older langgraph-checkpoint releases have no such helper.
    def get_checkpoint_metadata(config: Any, metadata: Any) -> Any:  # type: ignore[misc]
        return metadata

from ..errors import AgentCacheUsageError

if TYPE_CHECKING:
    from ..agent_cache import AgentCache

_LATEST_FIELD = "__checkpoint_latest"
_NS_FIELD_PREFIX = "ns:"
# Marks a field written through the serde. Fields without it are plain JSON from older versions.
_ENVELOPE_VERSION = 2


def _ns_prefix(ns: str) -> str:
    return f"{_NS_FIELD_PREFIX}{quote(ns, safe='')}|" if ns else ""


def _split_ns(field: str) -> tuple[str, str]:
    """Split a stored field into its checkpoint_ns and the rest."""
    if not field.startswith(_NS_FIELD_PREFIX):
        return "", field
    encoded, _, rest = field[len(_NS_FIELD_PREFIX):].partition("|")
    return unquote(encoded), rest


def _is_checkpoint_envelope(data: dict[str, Any]) -> bool:
    return data.get("v") == _ENVELOPE_VERSION


def _is_write_envelope(stored: Any) -> bool:
    """Whether a stored write is ours. A plain value from an older version can be any JSON."""
    return (
        isinstance(stored, dict)
        and stored.keys() == {"v", "task_path", "value"}
        and stored["v"] == _ENVELOPE_VERSION
        and isinstance(stored["value"], dict)
        and stored["value"].keys() == {"type", "data"}
    )


def _checkpoint_ref(data: dict[str, Any]) -> tuple[str, str, str]:
    """(checkpoint_ns, checkpoint_id, ts) of a stored checkpoint, in either format."""
    configurable = (data.get("config") or {}).get("configurable") or {}
    ns = configurable.get("checkpoint_ns") or ""
    if _is_checkpoint_envelope(data):
        return ns, configurable.get("checkpoint_id") or "", data.get("ts") or ""
    checkpoint = data.get("checkpoint") or {}
    return ns, checkpoint.get("id") or "", checkpoint.get("ts") or ""


class BetterDBSaver(BaseCheckpointSaver):
    """LangGraph checkpoint saver backed by AgentCache session storage."""

    def __init__(self, cache: "AgentCache") -> None:
        if not _LANGGRAPH_AVAILABLE:
            raise ImportError(
                "langgraph and langchain-core are required for BetterDBSaver. "
                "Install them with: pip install betterdb-agent-cache[langgraph]"
            )
        super().__init__()
        self._cache = cache

    # ── Serialisation ─────────────────────────────────────────────────────

    def _encode(self, value: Any) -> dict[str, str]:
        type_, payload = self.serde.dumps_typed(value)
        return {"type": type_, "data": base64.b64encode(payload).decode("ascii")}

    def _decode(self, value: dict[str, str]) -> Any:
        return self.serde.loads_typed((value["type"], base64.b64decode(value["data"])))

    def _decode_write(self, raw: str) -> tuple[str, Any]:
        stored = json.loads(raw)
        if _is_write_envelope(stored):
            return stored["task_path"], self._decode(stored["value"])
        return "", stored

    def _to_tuple(
        self, thread_id: str, data: dict[str, Any], write_fields: dict[str, str]
    ) -> CheckpointTuple:
        ns, checkpoint_id, _ = _checkpoint_ref(data)
        pending = _extract_pending_writes(write_fields, checkpoint_id, self._decode_write)
        if _is_checkpoint_envelope(data):
            checkpoint, metadata = self._decode(data["checkpoint"]), self._decode(data["metadata"])
        else:
            checkpoint, metadata = data.get("checkpoint"), data.get("metadata")
        return CheckpointTuple(
            config=_stored_config(thread_id, ns, checkpoint_id),  # type: ignore[arg-type]
            checkpoint=checkpoint,  # type: ignore[arg-type]
            metadata=metadata,  # type: ignore[arg-type]
            parent_config=data.get("parent_config"),
            pending_writes=pending,
        )

    # ── Read ──────────────────────────────────────────────────────────────

    async def aget_tuple(self, config: RunnableConfig) -> Optional[CheckpointTuple]:
        thread_id, ns = _thread_and_ns(config)
        if not thread_id:
            return None

        checkpoint_id: str | None = (config.get("configurable") or {}).get("checkpoint_id")
        if checkpoint_id:
            data = await self._checkpoint_by_id(thread_id, ns, checkpoint_id)
        else:
            data = await self._latest_checkpoint(thread_id, ns)
        if data is None:
            return None

        prefixes = [_ns_prefix(ns)]
        if ns and not _is_checkpoint_envelope(data):
            prefixes.insert(0, "")  # writes from an older version; those added since have a prefix
        writes: dict[str, str] = {}
        for prefix in prefixes:
            fields = await self._cache.session.scan_fields_by_prefix(
                thread_id, f"{prefix}writes:{quote(_checkpoint_ref(data)[1], safe='')}|"
            )
            writes.update(_strip_prefix(fields, prefix))
        return self._to_tuple(thread_id, data, writes)

    async def _read(self, thread_id: str, field: str) -> Optional[dict[str, Any]]:
        return _parse(await self._cache.session.get(thread_id, field))

    async def _checkpoint_by_id(
        self, thread_id: str, ns: str, checkpoint_id: str
    ) -> Optional[dict[str, Any]]:
        field = f"checkpoint:{checkpoint_id}"
        data = await self._read(thread_id, _ns_prefix(ns) + field)
        if data is None and ns:
            data = await self._read(thread_id, field)  # where older versions put it
        return data if data is not None and _checkpoint_ref(data)[0] == ns else None

    async def _latest_checkpoint(self, thread_id: str, ns: str) -> Optional[dict[str, Any]]:
        latest = await self._read(thread_id, _ns_prefix(ns) + _LATEST_FIELD)
        if latest is None and ns:
            latest = await self._read(thread_id, _LATEST_FIELD)
        if latest is None or _checkpoint_ref(latest)[0] == ns:
            return latest
        if _is_checkpoint_envelope(latest):
            # The root graph's. A new subgraph has stored nothing yet, and looking for checkpoints
            # from an older version would scan the thread for every one of them.
            return None

        # Older versions shared one latest pointer between all namespaces, and another one wrote it
        # last. The checkpoints themselves are intact, so take the newest of this namespace.
        fields = await self._cache.session.scan_fields_by_prefix(thread_id, "checkpoint:")
        parsed = [data for data in map(_parse, fields.values()) if data is not None]
        own = [data for data in parsed if _checkpoint_ref(data)[0] == ns]
        return max(own, key=_sort_key, default=None)

    async def alist(  # type: ignore[override]
        self,
        config: Optional[RunnableConfig],
        *,
        filter: Optional[dict[str, Any]] = None,
        before: Optional[RunnableConfig] = None,
        limit: Optional[int] = None,
    ) -> AsyncIterator[CheckpointTuple]:
        thread_id, _ = _thread_and_ns(config)
        if not thread_id:
            return
        configurable = (config or {}).get("configurable") or {}
        # As in LangGraph's own savers, no checkpoint_ns means every namespace of the thread.
        wanted_ns: str | None = configurable.get("checkpoint_ns")
        wanted_id: str | None = configurable.get("checkpoint_id")

        # Fast path: the latest checkpoint of one namespace, without loading the thread.
        if limit == 1 and not before and not filter and wanted_id is None and wanted_ns is not None:
            latest = await self.aget_tuple(config)  # type: ignore[arg-type]
            if latest is not None:
                yield latest
            return

        # General path: load all fields, partition into checkpoints and writes by namespace
        writes_by_ns: dict[str, dict[str, str]] = {}
        checkpoints: list[dict[str, Any]] = []
        for field, value in (await self._cache.session.get_all(thread_id)).items():
            ns, name = _split_ns(field)
            if name.startswith("writes:"):
                writes_by_ns.setdefault(ns, {})[name] = value
            elif name.startswith("checkpoint:"):
                data = _parse(value)
                if data is not None:
                    checkpoints.append(data)
        checkpoints.sort(key=_sort_key, reverse=True)

        # Ids sort by creation time. As in LangGraph's own savers, `before` is only compared, never
        # looked up: on a replay a subgraph is listed with the id of its parent's checkpoint.
        before_id: str | None = ((before or {}).get("configurable") or {}).get("checkpoint_id")

        yielded = 0
        for data in checkpoints:
            if limit is not None and yielded >= limit:
                break
            ns, checkpoint_id, _ = _checkpoint_ref(data)
            if wanted_ns is not None and ns != wanted_ns:
                continue
            if wanted_id is not None and checkpoint_id != wanted_id:
                continue
            if before_id and checkpoint_id >= before_id:
                continue
            writes = writes_by_ns.get(ns, {})
            if not _is_checkpoint_envelope(data):
                writes = {**writes_by_ns.get("", {}), **writes}
            item = self._to_tuple(thread_id, data, writes)
            if filter and any((item.metadata or {}).get(k) != v for k, v in filter.items()):
                continue
            yield item
            yielded += 1

    # ── Write ─────────────────────────────────────────────────────────────

    async def aput(
        self,
        config: RunnableConfig,
        checkpoint: Any,
        metadata: Any,
        new_versions: Any,
    ) -> RunnableConfig:
        thread_id, ns = _thread_and_ns(config)
        if not thread_id:
            raise AgentCacheUsageError("aput() requires config['configurable']['thread_id']")

        checkpoint_id = checkpoint["id"]
        parent_id = (config.get("configurable") or {}).get("checkpoint_id")
        stored = json.dumps({
            "v": _ENVELOPE_VERSION,
            "config": _stored_config(thread_id, ns, checkpoint_id),
            "parent_config": _stored_config(thread_id, ns, parent_id) if parent_id else None,
            "ts": checkpoint.get("ts"),
            "checkpoint": self._encode(checkpoint),
            "metadata": self._encode(get_checkpoint_metadata(config, metadata)),
        })

        # The checkpoint first, so the latest pointer never names one that is not there.
        prefix = _ns_prefix(ns)
        await self._cache.session.set(thread_id, f"{prefix}checkpoint:{checkpoint_id}", stored)
        await self._cache.session.set(thread_id, f"{prefix}{_LATEST_FIELD}", stored)

        return {
            **config,
            "configurable": {
                **(config.get("configurable") or {}),
                "checkpoint_ns": ns,
                "checkpoint_id": checkpoint_id,
            },
        }  # keeps the runtime objects LangGraph put in the config

    async def aput_writes(
        self,
        config: RunnableConfig,
        writes: list[tuple[str, Any]],
        task_id: str,
        task_path: str = "",
    ) -> None:
        thread_id, ns = _thread_and_ns(config)
        checkpoint_id = (config.get("configurable") or {}).get("checkpoint_id")
        if not thread_id or not checkpoint_id:
            raise AgentCacheUsageError(
                "aput_writes() requires both thread_id and checkpoint_id in config['configurable']"
            )

        base = f"{_ns_prefix(ns)}writes:{quote(checkpoint_id, safe='')}|{quote(task_id, safe='')}"
        await asyncio.gather(*(
            self._cache.session.set(
                thread_id,
                f"{base}|{quote(channel, safe='')}|{WRITES_IDX_MAP.get(channel, i)}",
                json.dumps({
                    "v": _ENVELOPE_VERSION,
                    "task_path": task_path,
                    "value": self._encode(value),
                }),
            )
            for i, (channel, value) in enumerate(writes)
        ))

    # ── Delete ────────────────────────────────────────────────────────────

    async def adelete_thread(self, thread_id: str) -> None:
        await self._cache.session.destroy_thread(thread_id)

    # ── Sync stubs (not supported) ────────────────────────────────────────

    def get_tuple(self, config: RunnableConfig) -> Optional[CheckpointTuple]:  # type: ignore[override]
        raise RuntimeError("BetterDBSaver is async-only. Use aget_tuple().")

    def list(self, config: Any, **kwargs: Any) -> Any:  # type: ignore[override]
        raise RuntimeError("BetterDBSaver is async-only. Use alist().")

    def put(self, *args: Any, **kwargs: Any) -> Any:  # type: ignore[override]
        raise RuntimeError("BetterDBSaver is async-only. Use aput().")

    def put_writes(self, *args: Any, **kwargs: Any) -> None:  # type: ignore[override]
        raise RuntimeError("BetterDBSaver is async-only. Use aput_writes().")


# ── Helpers ───────────────────────────────────────────────────────────────────

def _parse(raw: str | None) -> Optional[dict[str, Any]]:
    """A stored checkpoint, or None when it is absent or not a JSON object."""
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _sort_key(data: dict[str, Any]) -> tuple[int, str, str]:
    """Orders by timestamp, then id; an unreadable timestamp sorts as the oldest."""
    _, checkpoint_id, ts = _checkpoint_ref(data)
    try:
        return 1, datetime.fromisoformat(ts.replace("Z", "+00:00")).isoformat(), checkpoint_id
    except (ValueError, AttributeError):
        return 0, str(ts), checkpoint_id


def _strip_prefix(fields: dict[str, str], prefix: str) -> dict[str, str]:
    return {field.removeprefix(prefix): value for field, value in fields.items()}


def _decode_plain_write(raw: str) -> tuple[str, Any]:
    return "", json.loads(raw)


def _extract_pending_writes(
    all_fields: dict[str, str],
    checkpoint_id: str,
    decode: Callable[[str], tuple[str, Any]] = _decode_plain_write,
) -> list[tuple[str, str, Any]]:
    """Reconstruct pending writes from session fields.

    Key format: writes:{encoded_ckpt_id}|{encoded_task_id}|{encoded_channel}|{idx}
    All components are URL-encoded; literal ``|`` inside values appears as ``%7C``.

    Ordered by (task_path, task_id, idx), the order a live run applies them in.

    A task has one write per reserved channel (interrupt, resume, ...). Older versions numbered
    those by position, so a thread can hold theirs next to ours, which has the lower, negative idx.
    """
    prefix = f"writes:{quote(checkpoint_id, safe='')}|"
    items: list[tuple[tuple[str, str, int], tuple[str, str, Any]]] = []

    for field, raw_value in all_fields.items():
        if not field.startswith(prefix):
            continue
        parts = field[len(prefix):].split("|")
        if len(parts) != 3:
            continue
        task_id, channel = unquote(parts[0]), unquote(parts[1])
        try:
            idx = int(parts[2])
            task_path, value = decode(raw_value)
        except ValueError:
            continue
        items.append(((task_path, task_id, idx), (task_id, channel, value)))

    current: dict[tuple[str, str], int] = {}
    for (_, task_id, idx), (_, channel, _) in items:
        if channel in WRITES_IDX_MAP:
            current[task_id, channel] = min(idx, current.get((task_id, channel), idx))

    items.sort(key=lambda item: item[0])
    return [
        write
        for (_, task_id, idx), write in items
        if current.get((task_id, write[1]), idx) == idx
    ]
