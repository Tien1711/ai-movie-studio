import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

import muse_connection as muse_config

import app as studio
from muse_connection import muse_connection


def test_batch_queue_retries_temporary_windows_lock(monkeypatch, tmp_path):
    import batch_video_engine as batch
    import json

    path = tmp_path / "batch_queue.json"
    monkeypatch.setattr(batch, "QUEUE_FILE", path)
    monkeypatch.setattr(batch, "QUEUE_BAK_FILE", tmp_path / "backup.json")
    manager = batch.BatchVideoManager(recover_on_init=False)
    replace = batch.os.replace
    calls = []

    def transient_lock(src, dest):
        calls.append(src)
        if len(calls) <= 2:
            raise PermissionError("sharing violation")
        replace(src, dest)

    monkeypatch.setattr(batch.os, "replace", transient_lock)
    manager._write_queue([{"id": "bv_example"}])
    assert len(calls) == 4  # two lock retries, primary and backup
    assert json.loads(path.read_text())["videos"] == manager._read_queue() == [{"id": "bv_example"}]
    assert not list(tmp_path.glob("*.tmp"))


@pytest.mark.parametrize("expire", [False, True])
def test_queued_image_keeps_one_submission_after_115s(monkeypatch, tmp_path, expire):
    import types
    import httpx
    import batch_engine as be

    clock = [0]
    methods = []
    async def skip(seconds):
        clock[0] += seconds
    def handle(req):
        methods.append(req.method)
        if req.method == "POST":
            return httpx.Response(202, json={"id": "pending"})
        assert req.url.path.endswith("/pending")
        if expire or clock[0] < 180:
            return httpx.Response(200, json={"status": "queued"})
        if clock[0] < 240:
            return httpx.Response(200, json={"status": "in_progress"})
        return httpx.Response(200, json={"status": "completed", "url": "/frame.webp"})

    client = httpx.AsyncClient
    monkeypatch.setenv("MUSE_BROWSER_PORT", "18787")
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))
    monkeypatch.setattr(be, "time", types.SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(be, "asyncio", types.SimpleNamespace(sleep=skip))
    monkeypatch.setattr(be, "_download_validated", AsyncMock())
    task = be.generate_keyframe_image("frame", "http://127.0.0.1:18787", "fixture", str(tmp_path / "f"))
    if expire:
        with pytest.raises(be.BrowserImagePending, match="pending"):
            asyncio.run(task)
    else:
        assert asyncio.run(task)["url"].endswith("/frame.webp")
    assert methods.count("POST") == 1


def test_keyframe_retries_lost_reply_with_same_endpoint_and_submission(monkeypatch, tmp_path):
    import httpx
    import batch_engine

    requests = []

    def handle(request):
        requests.append(request)
        if len(requests) == 1:
            raise httpx.ReadTimeout("")
        if request.method == "POST":
            return httpx.Response(202, json={"id": "existing-image"})
        return httpx.Response(200, json={"status": "failed", "error": "fixture complete"})

    client = httpx.AsyncClient
    monkeypatch.setenv("MUSE_BROWSER_PORT", "18787")
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))
    monkeypatch.setattr(batch_engine.asyncio, "sleep", AsyncMock())
    with pytest.raises(RuntimeError, match="fixture complete"):
        asyncio.run(batch_engine.generate_keyframe_image(
            "A frame", "http://127.0.0.1:18787", "fixture", str(tmp_path / "frame.png")))
    assert [r.url.path for r in requests] == ["/v1/images/tasks", "/v1/images/tasks", "/v1/images/tasks/existing-image"]
    assert requests[0].headers["Idempotency-Key"] == requests[1].headers["Idempotency-Key"]


def test_browser_video_queue_does_not_consume_render_budget(monkeypatch):
    import types
    import httpx
    import batch_engine as be
    clock = [0]
    async def skip(seconds):
        clock[0] += seconds
    def handle(req):
        assert req.method == "GET" and req.url.path == "/v1/videos/same-id"
        if clock[0] < 1500:
            return httpx.Response(200, json={"status": "queued"})
        if clock[0] < 2000:
            return httpx.Response(200, json={"status": "in_progress"})
        return httpx.Response(200, json={"status": "completed", "url": "/clip.mp4"})
    monkeypatch.setattr(be, "time", types.SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(be, "asyncio", types.SimpleNamespace(sleep=skip))
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
            return await be.poll_video_task(client, "same-id", "https://muse.test", {}, 8, browser_task=True)
    assert asyncio.run(run()) == "https://muse.test/clip.mp4"


def test_browser_reconnects_after_socket_drop_and_prolonged_gateway_outage(monkeypatch):
    import batch_engine
    import httpx

    async def exercise():
        paths, notices = [], []
        async def handler(reader, writer):
            request = await reader.readuntil(b"\r\n\r\n")
            paths.append(request.splitlines()[0])
            if len(paths) > 1:
                body = b'{"status":"completed","url":"/film.mp4"}'
                status = b"503 Unavailable" if len(paths) <= 16 else b"200 OK"
                writer.write(b"HTTP/1.1 " + status + b"\r\nConnection: close\r\n\r\n" + body)
                await writer.drain()
            writer.close()
            await writer.wait_closed()

        async with await asyncio.start_server(handler, "127.0.0.1", 0) as server:
            base = "http://127.0.0.1:" + str(server.sockets[0].getsockname()[1])
            async with httpx.AsyncClient(trust_env=False) as client:
                # Keep network I/O real, skip only the poller's backoff.
                import types
                monkeypatch.setattr(batch_engine, "asyncio", types.SimpleNamespace(sleep=AsyncMock()))
                result = await asyncio.wait_for(batch_engine.poll_video_task(
                    client, "same-id", base, {}, 8, lambda _, msg: notices.append(msg),
                    browser_task=True,
                ), 15)
                assert result == base + "/film.mp4"
        assert paths == [b"GET /v1/videos/same-id HTTP/1.1"] * 17
        assert "Đang kết nối lại" in notices[0] and "Đã kết nối lại" in notices[-1]

    asyncio.run(exercise())


def test_resumed_scene_only_polls_its_saved_video_task(monkeypatch, tmp_path):
    import batch_engine
    client = AsyncMock()
    poll = AsyncMock(side_effect=RuntimeError("Đã tìm lại lượt cũ"))
    monkeypatch.setattr(batch_engine, "poll_video_task", poll)
    result = asyncio.run(batch_engine.process_scene(
        client, {"index": 8, "prompt": "A single take", "duration": 8, "voice_mode": "native"},
        asyncio.Semaphore(1), "http://127.0.0.1:18787", "fixture", str(tmp_path), "ai_voice",
        muse_provider="browser", raw_only=True, resume_browser_task="saved-id",
    ))
    client.post.assert_not_awaited()
    assert poll.await_args.args[1] == "saved-id"
    assert result["error"] == "Đã tìm lại lượt cũ"


@pytest.mark.parametrize("disconnect", ["submit", "poll"])
def test_studio_keeps_browser_render_identity_after_a_connection_loss(monkeypatch, tmp_path, disconnect):
    import batch_engine
    import httpx

    url = "http://127.0.0.1:18787/v1/videos"
    response = httpx.Response(202, json={"id": "browser-clip"}, request=httpx.Request("POST", url))
    client = AsyncMock()
    client.post.side_effect = [httpx.ReadTimeout("timeout"), response] if disconnect == "submit" else [response]
    finished = RuntimeError("Kết thúc mô phỏng.")
    poll = AsyncMock(side_effect=[finished] if disconnect == "submit"
                     else [httpx.NetworkError("Connection reset"), finished])
    monkeypatch.setattr(batch_engine, "poll_video_task", poll)
    monkeypatch.setattr(batch_engine.asyncio, "sleep", AsyncMock())

    out = asyncio.run(batch_engine.process_scene(
        client=client, scene={"index": 1, "prompt": "One scene", "duration": 8, "voice_mode": "native"},
        sem=asyncio.Semaphore(1), base_url="http://127.0.0.1:18787", api_key="fixture",
        output_dir=str(tmp_path), voice="ai_voice", muse_provider="browser", raw_only=True,
    ))

    assert out["error"] == str(finished)
    assert client.post.await_count == (2 if disconnect == "submit" else 1)
    assert {call.args[1] for call in poll.await_args_list} == {"browser-clip"}
    keys = [call.kwargs["headers"].get("Idempotency-Key") for call in client.post.await_args_list]
    assert len(set(keys)) == 1 and len(keys[0]) == 32


@pytest.mark.parametrize("ready", [True, False])
def test_browser_batch_checks_gateway_and_attaches_remote_image(monkeypatch, tmp_path, ready):
    import json

    import batch_engine
    import httpx
    import story_engine

    reference = "https://images.example.org/product.webp"
    image = b"RIFF\x00\x00\x00\x00WEBPfixture"
    monkeypatch.setattr(story_engine, "_pinned_fetch", lambda *args: (200, {}, image))
    calls = []

    def respond(request):
        calls.append(request)
        if request.url.path == "/admin/accounts":
            return httpx.Response(200, json={"ready": ready, "error": "Mở tab Muse."})
        return httpx.Response(422)

    original_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: original_client(
        transport=httpx.MockTransport(respond), **kwargs))
    results = asyncio.run(batch_engine.run_batch(
        scenes=[{"index": 1, "prompt": "A product demonstration", "duration": 8,
                 "reference_image": reference}],
        base_url="http://127.0.0.1:18787", api_key="fixture", output_dir=str(tmp_path),
        voice_mode="ai_voice", chain_mode="sequential", muse_provider="browser",
    ))
    assert all(call.headers["Authorization"] == "Bearer fixture" for call in calls)
    paths = [call.url.path for call in calls]
    if ready:
        assert paths == ["/admin/accounts", "/v1/videos"]
        payload = json.loads(calls[1].content)
        assert payload["duration"] == 8
        assert payload["reference_image"] == "data:image/webp;base64,UklGRgAAAABXRUJQZml4dHVyZQ=="
    else:
        assert paths == ["/admin/accounts"]
        assert results[0]["error"] == "Mở tab Muse."


def test_muse_browser_uses_its_own_endpoint_and_key(monkeypatch):
    monkeypatch.delenv("MUSE_PROVIDER", raising=False)
    monkeypatch.setenv("MUSE2API_URL", "http://gateway:18610")
    monkeypatch.setenv("MUSE2API_KEY", "gateway-key")
    assert muse_connection() == ("muse2api", "http://gateway:18610", "gateway-key")

    monkeypatch.setenv("MUSE_PROVIDER", "browser")
    monkeypatch.setenv("MUSE_BROWSER_PORT", "18788")
    monkeypatch.delenv("MUSE_BROWSER_KEY", raising=False)
    assert muse_connection() == ("browser", "http://127.0.0.1:18788", None)
    monkeypatch.setenv("MUSE_BROWSER_KEY", "browser-key")
    assert muse_connection() == ("browser", "http://127.0.0.1:18788", "browser-key")
    monkeypatch.setenv("MUSE_BROWSER_PORT", "65536")
    with pytest.raises(ValueError, match="MUSE_BROWSER_PORT"):
        muse_connection()


@pytest.mark.parametrize("ready", [False, True])
def test_studio_reports_browser_readiness(monkeypatch, ready):
    class Response:
        status_code = 200

        def json(self):
            return {"ready": ready, "accounts": [{"id": "browser"}] if ready else []}

    class Client:
        async def get(self, url, headers, timeout):
            assert url == "http://127.0.0.1:18787/admin/accounts"
            assert headers["Authorization"] == "Bearer browser-key"
            return Response()

    monkeypatch.setattr(studio, "MUSE_PROVIDER", "browser")
    monkeypatch.setattr(studio, "MUSE_API_URL", "http://127.0.0.1:18787")
    monkeypatch.setattr(studio, "MUSE_API_KEY", "browser-key")
    monkeypatch.setattr(studio, "get_http_client", lambda: Client())
    result = asyncio.run(studio.health_check())
    assert result["muse_provider"] == "browser"
    assert result["muse2api"] is ready
    assert result["accounts"] == int(ready)

def test_settings_applies_provider_without_restart(tmp_path, monkeypatch):
    import batch_video_engine

    queue_file = tmp_path / "batch_queue.json"
    queue_file.write_text('{"videos":[],"updated_at":0}', encoding="utf-8")
    monkeypatch.setattr(batch_video_engine, "QUEUE_FILE", queue_file)
    monkeypatch.setattr(studio, "RENDER_QUEUE", [])
    monkeypatch.setattr(studio, "JOBS", {})
    monkeypatch.setattr(studio, "ACTIVE_SHOT_TASKS", {})
    monkeypatch.setattr(muse_config, "MUSE_SETTINGS_FILE", tmp_path / "settings" / "muse.json")
    monkeypatch.setattr(studio, "MUSE_PROVIDER", "muse2api")
    monkeypatch.delenv("STUDIO_API_KEY", raising=False)
    monkeypatch.setenv("MUSE_PROVIDER", "muse2api")

    client = TestClient(studio.app)
    response = client.get("/api/settings/muse")
    assert response.json() == {
        "provider": "muse2api",
        "active_provider": "muse2api",
        "restart_required": False,
    }

    response = client.put("/api/settings/muse", json={"provider": "browser"})
    assert response.status_code == 200
    assert response.json() == {
        "provider": "browser",
        "active_provider": "browser",
        "restart_required": False,
    }
    assert client.get("/api/settings/muse").json() == response.json()
    assert muse_config.active_muse_provider() == "browser"

    invalid = client.put("/api/settings/muse", json={"provider": "remote"})
    assert invalid.status_code == 422
    assert muse_config.saved_muse_provider() == "browser"

    switched_back = client.put("/api/settings/muse", json={"provider": "muse2api"})
    assert switched_back.json()["restart_required"] is False


def test_settings_can_check_browser_while_muse2api_is_active(monkeypatch):
    monkeypatch.setattr(studio, "MUSE_PROVIDER", "muse2api")
    monkeypatch.delenv("STUDIO_API_KEY", raising=False)
    monkeypatch.setenv("MUSE_BROWSER_KEY", "browser-test-key")
    monkeypatch.setenv("MUSE_BROWSER_PORT", "18789")

    async def check(provider, url, key):
        assert (provider, url, key) == ("browser", "http://127.0.0.1:18789", "browser-test-key")
        return {"ready": True, "accounts": 1, "error": ""}

    monkeypatch.setattr(studio, "_check_muse_gateway", check)
    response = TestClient(studio.app).get("/api/settings/muse/health", params={"provider": "browser"})
    assert response.json() == {"ready": True, "accounts": 1, "error": ""}

def test_studio_proxies_chrome_profile_management_to_loopback(monkeypatch):
    profile_id = "a1e5c195-4465-45b4-a739-085d55d73576"
    calls = []
    monkeypatch.delenv("STUDIO_API_KEY", raising=False)
    monkeypatch.setenv("MUSE_BROWSER_PORT", "18787")
    monkeypatch.setenv("MUSE_BROWSER_KEY", "browser-fixture")

    class Response:
        is_success = True

        def json(self):
            return {"selected": profile_id, "profiles": [{"id": profile_id, "name": "1230"}]}

    class Client:
        async def request(self, method, url, headers, timeout, **kwargs):
            assert headers == {"Authorization": "Bearer browser-fixture"}
            calls.append((method, url, kwargs))
            return Response()

    monkeypatch.setattr(studio, "get_http_client", lambda: Client())
    client = TestClient(studio.app)
    result = client.put("/api/settings/muse/chrome-profiles/selection", json={"id": profile_id})
    assert result.json()["selected"] == profile_id
    assert calls == [("PUT", "http://127.0.0.1:18787/admin/chrome-profiles/selection", {"json": {"id": profile_id}})]
    assert "browser-fixture" not in result.text
    invalid = client.put("/api/settings/muse/chrome-profiles/selection", json={"id": "invalid"})
    assert invalid.status_code == 422

    pool_res = client.put("/api/settings/muse/chrome-profiles/pool", json={"enabled": True})
    assert pool_res.status_code == 200
    assert calls[-1] == ("PUT", "http://127.0.0.1:18787/admin/chrome-profiles/pool", {"json": {"enabled": True}})


def test_multi_film_production_workers_run_concurrently_without_double_claim(monkeypatch):
    import threading
    import batch_video_engine as batch

    jobs = [
        {"id": "bv_film_1", "status": "queued", "guided": True, "operation": {"action": "write"}},
        {"id": "bv_film_2", "status": "queued", "guided": True, "operation": {"action": "write"}},
    ]
    threads = {}
    claimed = set()
    both_started = threading.Event()
    release = threading.Event()
    seen = []

    def process(video_id):
        with batch._QUEUE_LOCK:
            seen.append(video_id)
            job = next(j for j in jobs if j["id"] == video_id)
            job["status"] = "running"
            if len(seen) == 2:
                both_started.set()
        release.wait(timeout=5)
        with batch._QUEUE_LOCK:
            job["status"] = "completed"

    def read_queue():
        with batch._QUEUE_LOCK:
            return [j.copy() for j in jobs]

    monkeypatch.setattr(batch, "_worker_threads", threads)
    monkeypatch.setattr(batch, "_claimed_video_ids", claimed)
    monkeypatch.setattr(batch, "_production_worker_limit", lambda: 2)
    monkeypatch.setattr(batch.BATCH_MANAGER, "_read_queue", read_queue)
    monkeypatch.setattr(batch, "_process_single_video", process)
    workers = set()
    try:
        batch.start_batch_worker()
        with batch._worker_lock:
            workers.update(threads.values())
        assert both_started.wait(timeout=5), "Both films must run concurrently on 2 browser lanes"
        assert sorted(seen) == ["bv_film_1", "bv_film_2"]
    finally:
        release.set()
        for worker in workers:
            worker.join(timeout=5)
    assert not threads
    assert not claimed

def test_quick_video_proxy_authenticates_private_browser_video_and_forwards_range(monkeypatch):
    video_path = "/v1/browser-media/12345678-1234-1234-1234-123456789abc.mp4"
    monkeypatch.delenv("STUDIO_API_KEY", raising=False)
    monkeypatch.setattr(studio, "MUSE_API_KEY", "browser-fixture-key")
    monkeypatch.setattr(studio, "MUSE_API_URL", "http://127.0.0.1:18787")

    class StatusClient:
        async def get(self, url, **kwargs):
            return studio.httpx.Response(200, json={"status": "completed", "video_url": video_path})

    class VideoBytes(studio.httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"ftyp"

    async def video_request(request):
        assert request.url.path == video_path
        assert request.headers["Authorization"] == "Bearer browser-fixture-key"
        assert request.headers["Range"] == "bytes=4-7"
        return studio.httpx.Response(206, headers={
            "Content-Type": "video/mp4", "Content-Length": "4",
            "Content-Range": "bytes 4-7/1200", "Accept-Ranges": "bytes",
        }, stream=VideoBytes())

    real_client = studio.httpx.AsyncClient
    monkeypatch.setattr(studio, "get_http_client", lambda: StatusClient())
    monkeypatch.setattr(studio.httpx, "AsyncClient", lambda **kwargs: real_client(
        transport=studio.httpx.MockTransport(video_request), **kwargs))
    response = TestClient(studio.app).get("/api/quick-video/example/stream", headers={"Range": "bytes=4-7"})
    assert response.status_code == 206
    assert response.content == b"ftyp"
    assert response.headers["content-range"] == "bytes 4-7/1200"
    assert muse_config.browser_media_headers("https://muse.ai" + video_path, studio.MUSE_API_URL, studio.MUSE_API_KEY) == {}


@pytest.mark.parametrize("provider", ["browser", "muse2api"])
def test_quick_video_sends_locked_speakers_and_sources(monkeypatch, provider):
    from contextlib import asynccontextmanager

    cast = [
        {"name": "Hải", "description": "Áo khoác xanh", "muse_voice": {"voice_id": "avocado_v2:MAI_03"}},
        {"name": "An", "description": "Áo mưa vàng", "muse_voice": {"voice_id": "avocado_v2:MAI_01"}},
    ]
    monkeypatch.delenv("STUDIO_API_KEY", raising=False)
    monkeypatch.setattr(studio, "MUSE_API_KEY", "fixture-key")
    monkeypatch.setattr(studio, "MUSE_PROVIDER", provider)
    monkeypatch.setattr(studio, "_selected_cast", lambda _: cast)
    captured = []

    class VideoClient:
        async def post(self, url, **kwargs):
            assert url.endswith("/v1/videos")
            captured.append(kwargs["json"]["prompt"])
            return studio.httpx.Response(202, json={"id": f"speech-{provider}"})

    @asynccontextmanager
    async def client():
        yield VideoClient()

    monkeypatch.setattr(studio, "_shared_client_ctx", client)
    res = TestClient(studio.app).post("/api/quick-video", json={
        "prompt": "A cinematic close shot with dramatic lighting on a dock at dusk in the rain",
        "dialogue": "Hải [radio]: Tôi nghe rõ.\nAn [thought]: Mình phải nhanh lên.",
        "voiceover": "Trời vừa tạnh.",
        "muse_narrator": {"voice_id": "avocado_v2:vd2_smoky_teacup"},
    })
    assert res.is_success, res.text
    visual, voice = captured[0].split("\n\n", 1)
    assert "Áo khoác xanh" not in visual and "Áo mưa vàng" in visual
    assert "avocado_v2:MAI_03" in voice and "avocado_v2:vd2_smoky_teacup" in voice
    assert voice.index('Off-screen narrator: "Trời vừa tạnh."') < voice.index('Hải: "Tôi nghe rõ."')
    assert "[INNER MONOLOGUE · ALL VISIBLE LIPS CLOSED] An:" in voice


@pytest.fixture
def windows_studio(monkeypatch):
    # Keep pathlib on the host platform while testing Studio's Windows branch.
    windows_os = SimpleNamespace(**vars(studio.os))
    windows_os.name = "nt"
    monkeypatch.setattr(studio, "os", windows_os)


def test_launch_muse_chrome_workers_uses_shared_gateway_without_explorer(monkeypatch, windows_studio):
    import subprocess

    calls = []

    async def request_open(method, path, **kwargs):
        calls.append((method, path, kwargs))
        return {"ok": True, "scheduled": 5, "missing": 0}

    monkeypatch.setattr(studio, "_get_windows_desktop_name", lambda: "Default")
    monkeypatch.setattr(studio, "_browser_profiles_request", request_open)
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **kw: pytest.fail("unexpected local launch"))

    client = TestClient(studio.app, base_url="http://127.0.0.1:8000")
    response = client.post(
        "/api/settings/muse/chrome-profiles/launch-workers",
        headers={"Origin": "http://127.0.0.1:8000"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["scheduled"] == 5 and body["missing"] == 0
    assert calls == [("POST", "/open", {"json": {"launchMissing": True}})]


def test_launch_muse_chrome_workers_refuses_hidden_desktop(monkeypatch, windows_studio):
    import subprocess

    calls = []
    monkeypatch.setattr(studio, "_get_windows_desktop_name", lambda: "exebox-hidden")
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **kw: calls.append(a))

    client = TestClient(studio.app, base_url="http://127.0.0.1:8000")
    response = client.post(
        "/api/settings/muse/chrome-profiles/launch-workers",
        headers={"Origin": "http://127.0.0.1:8000"},
    )
    assert response.status_code == 409
    assert calls == []
