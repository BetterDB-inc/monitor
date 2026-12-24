"""Capture what the Python BetterDBSaver stores, for the Session Explorer specs.

Runs real LangGraph graphs on fakeredis, so it needs no server:

    pip install -e "packages/agent-cache-py[dev]" langgraph langchain-core
    python scripts/session-fixtures/capture_agent_cache_py.py
"""
import asyncio
import json
from importlib.metadata import version
from pathlib import Path

import fakeredis
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.types import interrupt

from betterdb_agent_cache import AgentCache
from betterdb_agent_cache.adapters.langgraph import BetterDBSaver
from betterdb_agent_cache.types import AgentCacheOptions

OUT = (
    Path(__file__).resolve().parents[2]
    / "apps/api/test/fixtures/session-explorer/python/agent-cache-py.json"
)
TOOL_CALL = {"name": "get_weather", "args": {"city": "Sofia"}, "id": "call_weather_1"}


def agent(state: MessagesState) -> dict:
    return {"messages": [AIMessage("", tool_calls=[TOOL_CALL])]}


def tools(state: MessagesState) -> dict:
    return {"messages": [ToolMessage("18°C ☀️", name="get_weather", tool_call_id="call_weather_1")]}


def ask(state: MessagesState) -> dict:
    return {"messages": [AIMessage(interrupt("Confirm the booking?"))]}


def note(state: MessagesState) -> dict:
    return {"messages": [AIMessage("Checking availability.")]}


def build(saver: BetterDBSaver):
    # `ask` interrupts inside a subgraph while `note` finishes, which leaves a pending message.
    confirm = StateGraph(MessagesState)
    confirm.add_node("ask", ask)
    confirm.add_edge(START, "ask")
    confirm.add_edge("ask", END)

    graph = StateGraph(MessagesState)
    graph.add_node("agent", agent)
    graph.add_node("tools", tools)
    graph.add_node("confirm", confirm.compile())
    graph.add_node("note", note)
    graph.add_edge(START, "agent")
    graph.add_edge("agent", "tools")
    graph.add_edge("tools", "confirm")
    graph.add_edge("tools", "note")
    graph.add_edge("confirm", END)
    graph.add_edge("note", END)
    return graph.compile(checkpointer=saver)


async def main() -> None:
    client = fakeredis.FakeAsyncValkey()
    app = build(BetterDBSaver(AgentCache(AgentCacheOptions(client=client, name="sxfix:acpy"))))
    await app.ainvoke(
        {"messages": [HumanMessage("Времето в София?")]},
        {"configurable": {"thread_id": "user:42"}},
    )
    keys = [
        {"key": key.decode(), "type": "string", "pttl": -1, "value": (await client.get(key)).decode()}
        for key in sorted([k async for k in client.scan_iter("sxfix:acpy:session:*")])
    ]
    fixture = {
        "library": "betterdb-agent-cache (Python)",
        "langgraph": version("langgraph"),
        "keys": keys,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8", newline="\n")


asyncio.run(main())
