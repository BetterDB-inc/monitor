"""BetterDBSaver against real LangGraph graphs, compared with LangGraph's InMemorySaver."""
from __future__ import annotations

import json
import operator
from typing import Annotated, Any, TypedDict

import pytest

pytest.importorskip("langgraph")
fakeredis = pytest.importorskip("fakeredis")

from langchain_core.messages import AIMessage, HumanMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.types import Command, interrupt

from betterdb_agent_cache import AgentCache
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


def _config(thread_id: str) -> dict:
    return {"configurable": {"thread_id": thread_id}}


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
async def test_reads_an_older_write_that_has_a_v_key_of_its_own() -> None:
    saver = _saver()
    session = saver._cache.session
    await session.set("old", "__checkpoint_latest", _legacy("c1", "2026-01-01T00:00:00+00:00"))
    await session.set("old", "writes:c1|task|items|0", json.dumps({"v": 2, "name": "x"}))
    found = await saver.aget_tuple(_config("old"))
    assert found is not None
    assert found.pending_writes == [("task", "items", {"v": 2, "name": "x"})]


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
