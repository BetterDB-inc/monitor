"""Tests for the LangChain adapter."""
from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest

from betterdb_semantic_cache.adapters.langchain import BetterDBSemanticCache
from betterdb_semantic_cache.types import CacheCheckResult


def _make_mock_cache(*, hit: bool = False, response: str = "cached response") -> MagicMock:
    mock = MagicMock()
    mock.initialize = AsyncMock(return_value=None)
    mock.check = AsyncMock(return_value=CacheCheckResult(
        hit=hit, response=response if hit else None, confidence="high" if hit else "miss"
    ))
    mock.store = AsyncMock(return_value="test:entry:123")
    mock.flush = AsyncMock(return_value=None)
    return mock


@pytest.mark.asyncio
async def test_alookup_returns_none_on_miss():
    try:
        from langchain_core.caches import BaseCache
    except ImportError:
        pytest.skip("langchain-core not installed")

    mock_cache = _make_mock_cache(hit=False)
    lc_cache = BetterDBSemanticCache(mock_cache)
    result = await lc_cache.alookup("hello", "gpt-4o")
    assert result is None


@pytest.mark.asyncio
async def test_alookup_returns_generation_on_hit():
    try:
        from langchain_core.caches import BaseCache
        from langchain_core.outputs import ChatGeneration
    except ImportError:
        pytest.skip("langchain-core not installed")

    mock_cache = _make_mock_cache(hit=True, response="cached answer")
    lc_cache = BetterDBSemanticCache(mock_cache)
    result = await lc_cache.alookup("hello", "gpt-4o")
    assert result is not None
    assert len(result) == 1
    assert result[0].text == "cached answer"


@pytest.mark.asyncio
async def test_aupdate_calls_store():
    try:
        from langchain_core.caches import BaseCache
        from langchain_core.outputs import ChatGeneration
        from langchain_core.messages import AIMessage
    except ImportError:
        pytest.skip("langchain-core not installed")

    mock_cache = _make_mock_cache()
    lc_cache = BetterDBSemanticCache(mock_cache)

    gen = ChatGeneration(text="the answer", message=AIMessage("the answer"))
    await lc_cache.aupdate("hello", "gpt-4o", [gen])
    mock_cache.store.assert_awaited_once()
    args = mock_cache.store.call_args.args
    assert args[0] == "hello"
    assert args[1] == "the answer"


@pytest.mark.asyncio
async def test_chat_model_keeps_its_tool_call():
    chat_models = pytest.importorskip("langchain_core.language_models.chat_models")
    from langchain_core.messages import AIMessage
    from langchain_core.outputs import ChatGeneration, ChatResult

    class ToolCallingModel(chat_models.BaseChatModel):
        @property
        def _llm_type(self) -> str:
            return "test"

        def _generate(self, *args, **kwargs):
            message = AIMessage(
                "Let me check the weather.",
                tool_calls=[{"id": "call-1", "name": "weather", "args": {"city": "Sofia"}}],
            )
            return ChatResult(generations=[ChatGeneration(message=message)])

    entries: dict[str, str] = {}
    mock_cache = _make_mock_cache()

    async def check(prompt, options):
        hit = prompt in entries
        return CacheCheckResult(
            hit=hit, response=entries.get(prompt), confidence="high" if hit else "miss"
        )

    async def store(prompt, response, options):
        entries[prompt] = response

    mock_cache.check = check
    mock_cache.store = store
    model = ToolCallingModel(cache=BetterDBSemanticCache(mock_cache))

    for _ in range(2):
        message = await model.ainvoke("What is the weather in Sofia?")
        assert len(message.tool_calls) == 1
    assert entries == {}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "metadata",
    [
        {"finish_reason": "length"},
        {"finish_reason": "content_filter"},
        {"status": "incomplete"},
        {"stop_reason": "max_tokens"},
        {"finish_reason": "MAX_TOKENS"},
        {"finish_reason": "guardrail_intervened"},
        {"finish_reason": "content_filtered"},
    ],
)
async def test_aupdate_skips_unfinished_replies(metadata):
    pytest.importorskip("langchain_core")
    from langchain_core.messages import AIMessage
    from langchain_core.outputs import ChatGeneration

    mock_cache = _make_mock_cache()
    lc_cache = BetterDBSemanticCache(mock_cache)
    message = AIMessage("Never mix", response_metadata=metadata)
    await lc_cache.aupdate("Cleaning tips?", "llm", [ChatGeneration(message=message)])
    generation = ChatGeneration(message=AIMessage("Never mix"), generation_info=metadata)
    await lc_cache.aupdate("Cleaning tips?", "llm", [generation])
    mock_cache.store.assert_not_awaited()


@pytest.mark.asyncio
async def test_aupdate_stores_a_finished_reply():
    pytest.importorskip("langchain_core")
    from langchain_core.messages import AIMessage
    from langchain_core.outputs import ChatGeneration

    mock_cache = _make_mock_cache()
    message = AIMessage("Paris", response_metadata={"finish_reason": "stop"})
    await BetterDBSemanticCache(mock_cache).aupdate(
        "Capital of France?", "llm", [ChatGeneration(message=message)]
    )
    mock_cache.store.assert_awaited_once()


def test_sync_lookup_returns_none():
    try:
        from langchain_core.caches import BaseCache
    except ImportError:
        pytest.skip("langchain-core not installed")

    mock_cache = _make_mock_cache()
    lc_cache = BetterDBSemanticCache(mock_cache)
    # lookup() returns None (cache miss) rather than raising so LangChain
    # callers fall back to the LLM instead of propagating an exception.
    assert lc_cache.lookup("hello", "gpt-4o") is None


def test_sync_update_is_noop():
    try:
        from langchain_core.caches import BaseCache
    except ImportError:
        pytest.skip("langchain-core not installed")

    mock_cache = _make_mock_cache()
    lc_cache = BetterDBSemanticCache(mock_cache)
    # update() is a no-op rather than raising so LangChain callers that
    # try to store synchronously don't crash.
    lc_cache.update("hello", "gpt-4o", [])  # should not raise


@pytest.mark.asyncio
async def test_filter_by_model_sets_filter():
    try:
        from langchain_core.caches import BaseCache
    except ImportError:
        pytest.skip("langchain-core not installed")

    mock_cache = _make_mock_cache(hit=False)
    lc_cache = BetterDBSemanticCache(mock_cache, filter_by_model=True)
    await lc_cache.alookup("hello", "my-llm-config")
    opts = mock_cache.check.call_args.args[1]
    assert opts.filter is not None
    assert "@model:" in opts.filter
