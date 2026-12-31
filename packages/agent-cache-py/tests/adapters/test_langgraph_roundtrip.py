"""BetterDBSaver against real LangGraph graphs, compared with LangGraph's InMemorySaver."""
from __future__ import annotations

import importlib.util
import json
import operator
from typing import Annotated, Any, TypedDict

import pytest

pytest.importorskip("langgraph")
fakeredis = pytest.importorskip("fakeredis")

import langgraph.checkpoint.base as checkpoint_base
from langchain_core.messages import AIMessage, HumanMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.types import Command, interrupt

from betterdb_agent_cache import AgentCache
from betterdb_agent_cache.adapters import langgraph as adapter
from betterdb_agent_cache.adapters.langgraph import BetterDBSaver
from betterdb_agent_cache.types import AgentCacheOptions


class ListState(TypedDict):
    items: Annotated[list, operator.add]


class SubState(TypedDict):
    answer: str


def _saver() -> BetterDBSaver:
    client = fakeredis.FakeAsyncValkey()
    return BetterDBSaver(cache=AgentCache(AgentCacheOptions(client=client, name="t")))


@pytest.fixture(params=["reference", "betterdb"])
def saver(request: pytest.FixtureRequest) -> Any:
    return InMemorySaver() if request.param == "reference" else _saver()


def _config(thread_id: str, **configurable: str) -> dict:
    return {"configurable": {"thread_id": thread_id, **configurable}}


async def _put(saver: Any, ns: str, checkpoint_id: str, second: int) -> None:
    checkpoint = {
        **checkpoint_base.empty_checkpoint(),
        "id": checkpoint_id,
        "ts": f"2026-01-01T00:00:0{second}+00:00",
    }
    await saver.aput(_config("p", checkpoint_ns=ns), checkpoint, {}, {})


async def _listed(saver: Any, config: dict, **options: Any) -> list[tuple[str, str]]:
    found = [item.config["configurable"] async for item in saver.alist(config, **options)]
    return [(c["checkpoint_ns"], c["checkpoint_id"]) for c in found]


def _chatbot(saver: Any) -> Any:
    graph = StateGraph(MessagesState)
    graph.add_node("bot", lambda s: {"messages": [AIMessage(f"seen {len(s['messages'])}")]})
    graph.add_edge(START, "bot")
    graph.add_edge("bot", END)
    return graph.compile(checkpointer=saver)


def _parent_with_interrupting_subgraph(saver: Any) -> Any:
    inner = StateGraph(SubState)
    inner.add_node("ask", lambda s: {"answer": interrupt("ok?")})
    inner.add_edge(START, "ask")
    inner.add_edge("ask", END)
    subgraph = inner.compile()

    async def call(state: ListState) -> dict:
        return {"items": [(await subgraph.ainvoke({"answer": ""}))["answer"]]}

    outer = StateGraph(ListState)
    outer.add_node("call", call)
    outer.add_edge(START, "call")
    outer.add_edge("call", END)
    return outer.compile(checkpointer=saver)


@pytest.mark.asyncio
async def test_messages_survive_between_turns(saver: Any) -> None:
    app = _chatbot(saver)
    await app.ainvoke({"messages": [HumanMessage("my name is Amit")]}, _config("m"))
    result = await app.ainvoke({"messages": [HumanMessage("what is my name?")]}, _config("m"))
    assert [(type(m).__name__, m.content) for m in result["messages"]] == [
        ("HumanMessage", "my name is Amit"),
        ("AIMessage", "seen 1"),
        ("HumanMessage", "what is my name?"),
        ("AIMessage", "seen 3"),
    ]


@pytest.mark.asyncio
async def test_interrupt_is_reported_and_resumed(saver: Any) -> None:
    graph = StateGraph(ListState)
    graph.add_node("ask", lambda s: {"items": [interrupt("approve?")]})
    graph.add_edge(START, "ask")
    graph.add_edge("ask", END)
    app = graph.compile(checkpointer=saver)
    await app.ainvoke({"items": ["a"]}, _config("i"))
    state = await app.aget_state(_config("i"))
    assert [i.value for task in state.tasks for i in task.interrupts] == ["approve?"]
    assert await app.ainvoke(Command(resume="yes"), _config("i")) == {"items": ["a", "yes"]}


@pytest.mark.asyncio
async def test_subgraph_leaves_its_parent_alone(saver: Any) -> None:
    app = _parent_with_interrupting_subgraph(saver)
    await app.ainvoke({"items": ["parent"]}, _config("s"))
    assert (await app.aget_state(_config("s"))).values == {"items": ["parent"]}
    result = await app.ainvoke(Command(resume="yes"), _config("s"))
    assert result == {"items": ["parent", "yes"]}


@pytest.mark.asyncio
async def test_history_lists_only_the_root_graph(saver: Any) -> None:
    app = _parent_with_interrupting_subgraph(saver)
    await app.ainvoke({"items": ["parent"]}, _config("h"))
    history = [state async for state in app.aget_state_history(_config("h"))]
    assert {s.config["configurable"]["checkpoint_ns"] for s in history} == {""}
    assert history[0].values == {"items": ["parent"]}


@pytest.mark.asyncio
async def test_delete_thread_removes_subgraph_checkpoints(saver: Any) -> None:
    app = _parent_with_interrupting_subgraph(saver)
    await app.ainvoke({"items": ["parent"]}, _config("d"))
    await saver.adelete_thread("d")
    assert [item async for item in saver.alist(_config("d"))] == []


@pytest.mark.asyncio
async def test_limit_one_without_a_namespace_covers_every_namespace() -> None:
    saver = _saver()
    await _put(saver, "", "c1", 1)
    await _put(saver, "call:1", "s1", 2)
    assert await _listed(saver, _config("p"), limit=1) == [("call:1", "s1")]
    assert await _listed(saver, _config("p", checkpoint_ns=""), limit=1) == [("", "c1")]


@pytest.mark.asyncio
async def test_before_is_resolved_in_its_own_namespace() -> None:
    saver = _saver()
    await _put(saver, "", "c1", 1)
    await _put(saver, "", "c2", 2)
    await _put(saver, "call:1", "c2", 3)
    root = _config("p", checkpoint_ns="")
    # `before` names its namespace, or takes the listed one.
    for before in (
        _config("p", checkpoint_ns="", checkpoint_id="c2"),
        _config("p", checkpoint_id="c2"),
    ):
        assert await _listed(saver, root, before=before) == [("", "c1")]


@pytest.mark.asyncio
async def test_before_can_be_a_checkpoint_of_another_namespace(saver: Any) -> None:
    await _put(saver, "", "c1", 1)
    await _put(saver, "agent", "s2", 2)
    await _put(saver, "", "s3", 3)
    await _put(saver, "agent", "s4", 4)

    # How LangGraph finds a subgraph's checkpoint when its parent is replayed from s3.
    before = _config("p", checkpoint_id="s3")
    subgraph = _config("p", checkpoint_ns="agent")

    assert await _listed(saver, subgraph, before=before, limit=1) == [("agent", "s2")]


@pytest.mark.asyncio
async def test_replaying_a_parent_restores_its_subgraph(saver: Any) -> None:
    inner = StateGraph(ListState)
    inner.add_node("count", lambda s: {"items": [len(s["items"])]})
    inner.add_edge(START, "count")
    inner.add_edge("count", END)
    subgraph = inner.compile(checkpointer=True)  # keeps its state between the parent's turns

    async def agent(state: ListState) -> dict:
        return {"items": [(await subgraph.ainvoke({"items": ["in"]}))["items"]]}

    outer = StateGraph(ListState)
    outer.add_node("agent", agent)
    outer.add_edge(START, "agent")
    outer.add_edge("agent", END)
    app = outer.compile(checkpointer=saver)
    for turn in ("t1", "t2", "t3"):
        await app.ainvoke({"items": [turn]}, _config("r"))

    before_agent = [s async for s in app.aget_state_history(_config("r")) if s.next == ("agent",)]
    second_turn = before_agent[1]
    result = await app.ainvoke(None, second_turn.config)

    # The subgraph has its first turn, and not the third.
    assert result["items"] == ["t1", ["in", 1], "t2", ["in", 1, "in", 3]]


@pytest.mark.asyncio
async def test_filters_by_what_the_run_was_configured_with(saver: Any) -> None:
    app = _chatbot(saver)
    for thread_id, user_id in (("u1", "amy"), ("u2", "bob")):
        config = {**_config(thread_id, user_id=user_id), "metadata": {"tenant": "acme"}}
        await app.ainvoke({"messages": [HumanMessage("hi")]}, config)

    assert len(await _listed(saver, _config("u1"), filter={"user_id": "amy"})) == 3
    assert len(await _listed(saver, _config("u1"), filter={"tenant": "acme"})) == 3
    assert await _listed(saver, _config("u2"), filter={"user_id": "amy"}) == []


@pytest.mark.parametrize("missing", ["WRITES_IDX_MAP", "get_checkpoint_metadata"])
def test_loads_with_an_older_checkpoint_library(
    missing: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delattr(checkpoint_base, missing)
    spec = importlib.util.spec_from_file_location(
        "betterdb_agent_cache.adapters._langgraph_older_library", adapter.__file__
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module._LANGGRAPH_AVAILABLE


def _legacy(checkpoint_id: str, ts: str, ns: str = "") -> str:
    """A checkpoint as older versions stored it."""
    configurable = {"thread_id": "old", "checkpoint_ns": ns, "checkpoint_id": checkpoint_id}
    return json.dumps({
        "config": {"configurable": configurable},
        "checkpoint": {"id": checkpoint_id, "ts": ts, "channel_values": {"items": [checkpoint_id]}},
        "metadata": {"step": 1},
        "parent_config": None,
    })


@pytest.mark.asyncio
async def test_reads_checkpoints_stored_by_older_versions() -> None:
    saver = _saver()
    session = saver._cache.session
    await session.set("old", "checkpoint:c1", _legacy("c1", "2026-01-01T00:00:00+00:00"))
    await session.set("old", "__checkpoint_latest", _legacy("c1", "2026-01-01T00:00:00+00:00"))
    await session.set("old", "writes:c1|task|items|0", json.dumps("pending"))
    found = await saver.aget_tuple(_config("old"))
    assert found is not None
    assert found.checkpoint["channel_values"] == {"items": ["c1"]}
    assert found.pending_writes == [("task", "items", "pending")]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "value",
    [
        {"v": 2, "name": "x"},
        {"v": 2, "task_path": "x"},
        {"v": 2, "task_path": "x", "value": {"type": "a"}},
    ],
)
async def test_reads_an_older_write_that_looks_like_an_envelope(value: dict) -> None:
    saver = _saver()
    session = saver._cache.session
    await session.set("old", "__checkpoint_latest", _legacy("c1", "2026-01-01T00:00:00+00:00"))
    await session.set("old", "writes:c1|task|items|0", json.dumps(value))
    found = await saver.aget_tuple(_config("old"))
    assert found is not None
    assert found.pending_writes == [("task", "items", value)]


@pytest.mark.asyncio
async def test_recovers_a_latest_pointer_a_subgraph_overwrote_in_an_older_version() -> None:
    saver = _saver()
    session = saver._cache.session
    await session.set("old", "checkpoint:c1", _legacy("c1", "2026-01-01T00:00:00+00:00"))
    await session.set("old", "checkpoint:c2", _legacy("c2", "2026-01-01T00:00:01+00:00"))
    subgraph = _legacy("s1", "2026-01-01T00:00:02+00:00", ns="call:1")
    await session.set("old", "checkpoint:s1", subgraph)
    await session.set("old", "__checkpoint_latest", subgraph)
    found = await saver.aget_tuple(_config("old"))
    assert found is not None
    assert found.checkpoint["id"] == "c2"


@pytest.mark.asyncio
async def test_an_answer_replaces_the_one_an_older_version_stored() -> None:
    saver = _saver()
    session = saver._cache.session
    stored = _legacy("c1", "2026-01-01T00:00:00+00:00")
    await session.set("old", "checkpoint:c1", stored)
    await session.set("old", "__checkpoint_latest", stored)
    # Older versions numbered a resume by its position among the writes of the task.
    await session.set("old", "writes:c1|task|__resume__|1", json.dumps(["a1"]))
    config = _config("old", checkpoint_ns="", checkpoint_id="c1")
    await saver.aput_writes(config, [("__resume__", ["a1", "a2"])], "task")
    found = await saver.aget_tuple(config)
    assert found is not None
    assert found.pending_writes == [("task", "__resume__", ["a1", "a2"])]


@pytest.mark.asyncio
async def test_reads_a_subgraph_checkpoint_stored_by_an_older_version() -> None:
    saver = _saver()
    session = saver._cache.session
    # Older versions kept every namespace in the same fields.
    await session.set("old", "checkpoint:c1", _legacy("c1", "2026-01-01T00:00:00+00:00"))
    for ns, checkpoint_id, second in (("call:1", "s1", 1), ("call:1", "s2", 2), ("call:2", "s3", 3)):
        stored = _legacy(checkpoint_id, f"2026-01-01T00:00:0{second}+00:00", ns=ns)
        await session.set("old", f"checkpoint:{checkpoint_id}", stored)
        await session.set("old", "__checkpoint_latest", stored)
    await session.set("old", "writes:s2|task|items|0", json.dumps("older"))
    subgraph = _config("old", checkpoint_ns="call:1")
    by_id = _config("old", checkpoint_ns="call:1", checkpoint_id="s2")
    await saver.aput_writes(by_id, [("items", "newer")], "task2")

    writes = [("task", "items", "older"), ("task2", "items", "newer")]
    listed = [item async for item in saver.alist(subgraph)]
    assert [item.checkpoint["id"] for item in listed] == ["s2", "s1"]
    for found in (await saver.aget_tuple(subgraph), await saver.aget_tuple(by_id), listed[0]):
        assert found is not None
        assert found.checkpoint["id"] == "s2"
        assert found.pending_writes == writes
    wrong_ns = _config("old", checkpoint_ns="call:2", checkpoint_id="s2")
    assert await saver.aget_tuple(wrong_ns) is None


@pytest.mark.asyncio
async def test_a_new_subgraph_does_not_scan_a_thread_this_version_wrote() -> None:
    saver = _saver()
    await _put(saver, "", "c1", 1)
    saver._cache.session.scan_fields_by_prefix = None  # type: ignore[assignment]
    assert await saver.aget_tuple(_config("p", checkpoint_ns="call:1")) is None
