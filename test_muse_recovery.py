"""Regression coverage for durable queue and interrupted parallel Muse jobs."""
import asyncio
import json
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest

import batch_engine as media
import batch_video_engine as batch
import studio_workflow as wf


@pytest.fixture
def isolated(monkeypatch, tmp_path):
    monkeypatch.setattr(batch, "BATCH_DIR", tmp_path)
    monkeypatch.setattr(batch, "QUEUE_FILE", tmp_path / "queue.json")
    monkeypatch.setattr(batch, "QUEUE_BAK_FILE", tmp_path / "backup.json")
    monkeypatch.setattr(batch, "active_muse_provider", lambda: "browser")
    monkeypatch.setattr(wf, "image_workers", AsyncMock(return_value=2))
    return tmp_path


@pytest.mark.parametrize("damage", [None, "bad json", "{}", '{"videos":null}', '{"videos":[{}]}'])
def test_queue_rescue(isolated, damage):
    videos = [{"id": "bv_a00ba177", "status": "review"}]
    batch.QUEUE_BAK_FILE.write_text(json.dumps({"videos": videos}))
    if damage is not None:
        batch.QUEUE_FILE.write_text(damage)
    manager = batch.BatchVideoManager()
    assert manager._read_queue() == videos
    assert json.loads(batch.QUEUE_FILE.read_text())["videos"] == videos
    assert bool(list(isolated.glob("*.damaged"))) == (damage is not None)
    manager.update_video(videos[0]["id"], {"progress": 10})
    assert batch.BatchVideoManager()._read_queue()[0]["progress"] == 10


def test_corrupt_both_never_publishes_empty(isolated):
    for path in [batch.QUEUE_FILE, batch.QUEUE_BAK_FILE]:
        path.write_text("{bad")
    with pytest.raises(RuntimeError, match="bảo toàn"):
        batch.BatchVideoManager()
    assert batch.QUEUE_FILE.read_text() == batch.QUEUE_BAK_FILE.read_text() == "{bad"


@pytest.mark.parametrize("action", ["clip", "image"])
def test_restart_isolates_unknown_and_keeps_confirmed(isolated, monkeypatch, action):
    vid = "bv_12345678"
    wf.directory(vid).mkdir()
    manager = batch.BatchVideoManager()
    monkeypatch.setattr(batch, "BATCH_MANAGER", manager)
    task = str(uuid4())
    op = dict(action=action, pending=[1, 2, 3], active=[1, 2],
              browser_tasks={"1": task}, errors=[], clip_parallel_mode="full_parallel")
    video = dict(id=vid, status="running", operation=op, scenes=[{"index": i} for i in [1, 2, 3]])
    manager._write_queue([video])
    resumed = []

    async def work(v, s, kind, path, progress):
        i = s["index"]
        checkpoint = manager.get_video(vid)["operation"]
        assert i in checkpoint["active"]
        resumed.append((i, checkpoint["browser_tasks"].get(str(i))))
        if i == 3:
            progress(i, "accepted", {"browser_task": "new-task"})
        await asyncio.sleep(0)
        s["done"] = True

    monkeypatch.setattr(wf, "produce", work)
    wf.run(manager.get_video(vid))
    current = manager.get_video(vid)
    assert resumed == [(1, task), (3, None)]
    assert current["last_browser_tasks"] == {"1": task, "3": "new-task"}
    assert "chưa xác nhận" in current["scenes"][1]["error"]
    assert current["scenes"][0]["done"] and current["scenes"][2]["done"]


@pytest.mark.parametrize("action", ["clip", "image"])
def test_waiting_scenes_not_marked_active(isolated, monkeypatch, action):
    vid = "bv_12345678"
    wf.directory(vid).mkdir()
    manager = batch.BatchVideoManager()
    monkeypatch.setattr(batch, "BATCH_MANAGER", manager)
    op = dict(action=action, pending=[1, 2, 3, 4], active=[], errors=[], clip_parallel_mode="full_parallel")
    video = dict(id=vid, status="running", operation=op, scenes=[{"index": i} for i in op["pending"]])
    manager._write_queue([video])

    async def interrupted(v, scene, kind, path, progress):
        progress(scene["index"], "accepted", {"browser_task": str(uuid4())})
        await asyncio.sleep(0)
        raise asyncio.CancelledError()

    monkeypatch.setattr(wf, "produce", interrupted)
    wf.run(manager.get_video(vid))
    saved = manager.get_video(vid)["operation"]
    assert set(saved["active"]) <= {1, 2}
    assert saved["pending"] == [1, 2, 3, 4]
    assert set(saved["browser_tasks"]) == {"1", "2"}


def test_image_resume_never_posts_again(monkeypatch, tmp_path):
    task = str(uuid4())
    calls = []

    def handle(req):
        calls.append(req.method)
        assert req.url.path.endswith(task)
        return httpx.Response(200, json={"status": "failed", "error": "Hết hạn theo dõi"})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))
    monkeypatch.setattr(media.asyncio, "sleep", AsyncMock())
    with pytest.raises(media.BrowserImageFailure, match="Hết hạn"):
        asyncio.run(media.generate_keyframe_image(
            "scene", media.muse_connection("browser")[1], "fixture", str(tmp_path / "x"), resume_browser_task=task,
        ))
    assert calls == ["GET"]


def test_browser_pool_grows_mid_batch_without_exceeding_user_limit(isolated, monkeypatch):
    async def run():
        started = []
        release = asyncio.Event()
        sem = asyncio.Semaphore(1)

        async def job(idx):
            async with sem:
                started.append(idx)
                if len(started) == 3:
                    release.set()
                await release.wait()
                return idx

        async def capacity(limit):
            assert limit == 3 and started == [0]
            return 5  # The user requested a smaller cap.

        monkeypatch.setattr(wf, "image_workers", capacity)
        results = await asyncio.wait_for(wf._gather_browser_jobs(
            (job(n) for n in range(6)), sem, 1, 3, poll_seconds=0.02), 2)
        assert results == list(range(6))
        for _ in range(3):
            await asyncio.wait_for(sem.acquire(), 0.5)
        assert sem.locked()

    asyncio.run(run())


def test_broken_chain_marks_waiting_scenes_and_finishes_other_segments(isolated, monkeypatch):
    vid = "bv_12345678"
    wf.directory(vid).mkdir()
    video = {"id": vid, "chain_fallback_mode": "stop", "scenes": [{"index": i} for i in (1, 2, 3)]}
    called, done = [], {}

    async def render(video, scene, *_):
        called.append(scene["index"])
        if scene["index"] == 1:
            raise ValueError("missing frame")

    monkeypatch.setattr(wf, "produce", render)
    errors = asyncio.run(wf.produce_clip_segments(
        video, [[1, 2], [3]], 2, None, on_done=lambda i, error: done.update({i: error})))
    assert called == [1, 3] and len(errors) == 2
    assert "chờ dựng lại cảnh 1" in done[2] and done[3] is None
