import asyncio
from types import SimpleNamespace

import pytest

from backend import app as app_mod


def test_sync_batch_limit_env_parsing_and_bounds(monkeypatch):
    monkeypatch.delenv("RIFFLE_SYNC_BATCH_LIMIT", raising=False)
    assert app_mod._sync_batch_limit() == 200
    monkeypatch.setenv("RIFFLE_SYNC_BATCH_LIMIT", "45")
    assert app_mod._sync_batch_limit() == 45
    monkeypatch.setenv("RIFFLE_SYNC_BATCH_LIMIT", "9999")
    assert app_mod._sync_batch_limit() == 500
    monkeypatch.setenv("RIFFLE_SYNC_BATCH_LIMIT", "0")
    assert app_mod._sync_batch_limit() == 1
    monkeypatch.setenv("RIFFLE_SYNC_BATCH_LIMIT", "not-a-number")
    assert app_mod._sync_batch_limit() == 200


def test_start_sync_task_coalesces_running_work(monkeypatch):
    monkeypatch.setenv("RIFFLE_SYNC_BATCH_LIMIT", "17")
    started = asyncio.Event()
    release = asyncio.Event()
    calls = []

    class FakeSyncManager:
        async def sync_once(self, limit=30):
            calls.append(limit)
            if len(calls) == 1:
                started.set()
                await release.wait()
            return {"status": "idle"}

    state = SimpleNamespace(sync_manager=FakeSyncManager(), sync_task=None)
    app = SimpleNamespace(state=state)

    async def run():
        first = app_mod._start_sync_task(app)
        await asyncio.wait_for(started.wait(), 1)
        second = app_mod._start_sync_task(app)
        assert second is first
        release.set()
        await asyncio.wait_for(first, 1)

        # A request during a running pass queues exactly one follow-up pass.
        follow_up = state.sync_task
        for _ in range(5):
            if follow_up is not first:
                break
            await asyncio.sleep(0)
            follow_up = state.sync_task
        assert follow_up is not first
        await asyncio.wait_for(follow_up, 1)

        # Completed tasks allow a fresh sync pass.
        refreshed = app_mod._start_sync_task(app)
        assert refreshed is not follow_up
        await asyncio.wait_for(refreshed, 1)

    asyncio.run(run())
    assert calls == [17, 17, 17]


def test_periodic_sync_loop_survives_sync_errors(monkeypatch):
    calls = []

    class FlakySyncManager:
        async def sync_once(self, limit=30):
            calls.append(limit)
            if len(calls) == 1:
                raise RuntimeError("boom")
            return {"status": "idle"}

    state = SimpleNamespace(sync_manager=FlakySyncManager(), sync_task=None)
    app = SimpleNamespace(state=state)
    sleeps = 0

    async def fake_sleep(seconds):
        nonlocal sleeps
        sleeps += 1
        if sleeps >= 3:
            raise asyncio.CancelledError

    monkeypatch.setattr(app_mod.asyncio, "sleep", fake_sleep)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(app_mod._periodic_sync_loop(app, interval_seconds=1))
    assert len(calls) == 2
