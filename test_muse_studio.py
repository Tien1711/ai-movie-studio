"""Exercise the studio's motion, review and subtitle paths without using a Muse account."""

import asyncio
import base64
import io
import json
import shutil
import subprocess

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

import affiliate_engine
import app
import batch_engine
import batch_video_engine as batch
import composer


def test_product_instructions_in_outgoing_prompt():
    lock = affiliate_engine.build_product_dna_lock("Test product")
    prompt = (
        "Slow dolly toward the label. " + lock + " " + affiliate_engine.FIDELITY_BLOCK
    )
    shot = batch_engine.build_scene_prompt(
        {
            "prompt": prompt,
            "voiceover": "Lời kể ngoài hình.",
            "offscreen_narration": True,
        }
    )
    assert lock in shot["prompt"] and affiliate_engine.FIDELITY_BLOCK in shot["prompt"]
    assert "talking with expressive" not in shot["prompt"]


def test_every_affiliate_shot_receives_product_photo(tmp_path, monkeypatch):
    async def prefetch(*args, **kwargs):
        return {}

    references = []

    async def render(client, scene, *args, **kwargs):
        references.append(scene["reference_image"])
        return {
            "index": scene["index"],
            "status": "done",
            "last_frame_path": "generated-frame.jpg",
        }

    transport = httpx.MockTransport(
        lambda _: httpx.Response(200, json={"status": "ok"})
    )
    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: client_class(transport=transport, **kw)
    )
    monkeypatch.setattr(batch_engine, "prefetch_scene", prefetch)
    monkeypatch.setattr(batch_engine, "process_scene", render)
    scenes = [
        {"index": i, "reference_image": "original-product.jpg", "keep_reference": True}
        for i in range(1, 5)
    ]
    asyncio.run(
        batch_engine.run_batch(
            scenes,
            "https://muse.test",
            "fixture",
            str(tmp_path),
            chain_mode="sequential",
        )
    )
    assert references == ["original-product.jpg"] * 4


def test_ensemble_reference_contains_both_portraits_in_named_order():
    portraits = []
    for name, color in [("Mai", "red"), ("An", "blue")]:
        img = io.BytesIO()
        Image.new("RGB", (64, 64), color).save(img, "PNG")
        portraits.append(
            {
                "name": name,
                "avatar": "data:image/png;base64,"
                + base64.b64encode(img.getvalue()).decode(),
            }
        )
    uri, prompt = batch._cast_reference(portraits)
    with Image.open(io.BytesIO(base64.b64decode(uri.split(",")[1]))) as sheet:
        assert sheet.getpixel((160, 160))[0] > 220
        assert sheet.getpixel((480, 160))[2] > 220
    assert "Mai, An" in prompt


@pytest.mark.parametrize("guided", [False, True])
def test_muse_draft_motion_and_review(tmp_path, monkeypatch, guided):
    root = tmp_path / "workspace"
    store = root / "_batch_videos"
    store.mkdir(parents=True)
    monkeypatch.setattr(batch, "BATCH_DIR", store)
    monkeypatch.setattr(app, "BATCH_DIR", store)
    monkeypatch.setattr(batch, "QUEUE_FILE", store / "queue.json")
    monkeypatch.setattr(batch, "QUEUE_BAK_FILE", store / "backup.json")
    monkeypatch.setattr(batch_engine, "_WORKSPACE_ROOT", root)
    monkeypatch.setattr(batch, "start_batch_worker", lambda: None)
    monkeypatch.setattr(
        batch, "muse_connection", lambda _: ("browser", "https://muse.test", "test-key")
    )
    reference = "data:image/png;base64,iVBORw0KGgo="
    monkeypatch.setattr(
        app,
        "load_characters",
        lambda: [
            {
                "id": "mai",
                "name": "Mai",
                "description": "A green coat and a black braid",
                "avatar": reference,
            }
        ],
    )
    flags = ["-hide_banner", "-loglevel", "error", "-y"]
    src = tmp_path / "source.mp4"
    sound = tmp_path / "speech.mp3"
    subprocess.run(
        [
            composer.FFMPEG,
            *flags,
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=320x240:r=30:d=5",
            "-c:v",
            "libx264",
            str(src),
        ],
        check=True,
    )
    subprocess.run(
        [composer.FFMPEG, *flags, "-f", "lavfi", "-i", "sine=duration=1", str(sound)],
        check=True,
    )
    sent = []

    png = io.BytesIO()
    Image.new("RGB", (100, 100), "gold").save(png, "PNG")

    def provider(request):
        if request.url.path == "/v1/images/tasks":
            return httpx.Response(200, json={"data": [{"url": "/frame.png"}]})
        if request.url.path == "/frame.png":
            return httpx.Response(
                200, content=png.getvalue(), headers={"content-type": "image/png"}
            )
        if request.url.path == "/v1/videos" and request.method == "POST":
            sent.append(json.loads(request.content))
            return httpx.Response(202, json={"id": "fixture"})
        if request.url.path == "/v1/videos/fixture":
            return httpx.Response(
                200, json={"status": "done", "video_url": "https://muse.test/media.mp4"}
            )
        assert request.url.path == "/media.mp4"
        return httpx.Response(
            200, content=src.read_bytes(), headers={"content-type": "video/mp4"}
        )

    async def tts(text, voice, path):
        shutil.copy2(sound, path)
        return 1.0, False, ""

    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: client_class(transport=httpx.MockTransport(provider), **kw),
    )
    monkeypatch.setattr(batch_engine, "generate_tts_with_status", tts)
    monkeypatch.setattr(
        batch,
        "_generate_scene_image",
        lambda **kw: (_ for _ in ()).throw(AssertionError("slideshow")),
    )
    client = TestClient(app.app)
    draft = {
        "guided": guided,
        "title": "Test studio",
        "aspect_ratio": "16:9",
        "cast_ids": ["mai"],
        "subtitle_style": "karaoke",
        "subtitle_position": "top",
        "scenes": [
            {"prompt": "Mai opens the door", "voiceover": "Mai mở cửa.", "duration": 5, "setting": "Hall, morning"},
            {
                "prompt": "Camera follows the footsteps",
                "voiceover": "Bước chân tiến gần.",
                "setting": "Hall, morning",
                "duration": 5,
            },
        ],
    }
    result = client.post("/api/muse-studio/drafts", json=draft)
    assert result.status_code == 200, result.text
    vid = result.json()["id"]
    assert not sent and batch.BATCH_MANAGER.get_video(vid)["status"] == "draft"
    draft["title"] = "Phim đã biên tập"
    assert client.put(f"/api/muse-studio/drafts/{vid}", json=draft).is_success
    if guided:

        def act(action, indexes, **extra):
            item = batch.BATCH_MANAGER.get_video(vid)
            return client.post(
                f"/api/muse-studio/{vid}/actions",
                json={
                    "action": action,
                    "indexes": indexes,
                    "version": item["updated_at"],
                    **extra,
                },
            )

        assert act("clip", [1]).status_code == 409
        assert act("image", [1, 2]).is_success
        batch._process_single_video(vid)
        assert act("approve_image", [1, 2]).is_success
        assert act("clip", [1, 2]).is_success
        batch._process_single_video(vid)
        assert len(sent) == 2
        for idx, sent_shot in enumerate(sent, 1):
            source = "1/media/frame" if idx == 1 else "1/media/last_frame"
            photo = client.get(f"/api/muse-studio/{vid}/scenes/{source}").content
            assert base64.b64decode(sent_shot["reference_image"].split(",")[1]) == photo
        import zipfile

        bundle = client.get(f"/api/muse-studio/{vid}/scenes/2/handoff")
        assert bundle.is_success
        with zipfile.ZipFile(io.BytesIO(bundle.content)) as z:
            handoff = json.loads(z.read("shot.json"))
            assert (
                handoff["reference_source"] == "last_frame"
                and z.read(handoff["first_frame"]) == photo
            )
        assert act("narrated", []).status_code == 409
        assert act("approve_clip", [1, 2]).is_success
        assert act("narrated", []).is_success
        batch._process_single_video(vid)
        item = batch.BATCH_MANAGER.get_video(vid)
        assert item["status"] == "completed", item["error"]
        assert (
            item["inspection"]["width"] == 1920
            and item["inspection"]["lufs"] is not None
        )
        assert client.get(f"/api/batch-videos/{vid}/video").content[4:8] == b"ftyp"
        assert "Bước chân" in client.get(f"/api/batch-videos/{vid}/subtitles").text
        assert act("compose", [], include_subtitles=False).is_success
        batch._process_single_video(vid)
        clean = batch.BATCH_MANAGER.get_video(vid)
        assert clean["status"] == "completed", clean["error"]
        assert clean["include_subtitles"] is False and clean["srt_url"] is None
        assert not (store / vid / "subtitles.srt").exists()
        assert act("approve_image", [1], approved=False).is_success
        assert not batch.BATCH_MANAGER.get_video(vid)["scenes"][0]["clip"]
        assert batch.BATCH_MANAGER.get_video(vid)["scenes"][1]["stale_join"]
        assert not act("approve_clip", [2]).is_success
        assert client.get(f"/api/batch-videos/{vid}/video").status_code == 409
        assert client.get(
            f"/api/muse-studio/{vid}/scenes/1/media/previous_clip"
        ).is_success
        assert act("restore", [1]).is_success
        restored = batch.BATCH_MANAGER.get_video(vid)["scenes"][0]
        assert (
            restored["clip"] and restored["frame_approved"] and not restored["approved"]
        )
        return
    assert client.post(f"/api/batch-videos/{vid}/run").is_success
    batch._process_single_video(vid)
    item = batch.BATCH_MANAGER.get_video(vid)
    assert item["status"] == "completed", item["error"]
    assert item["title"] == draft["title"]
    assert client.put(f"/api/muse-studio/drafts/{vid}", json=draft).status_code == 409
    assert len(sent) == 2 and sent[0]["reference_image"] == reference
    assert sent[1]["reference_image"].startswith("data:image/jpeg;")
    assert "A green coat and a black braid" in sent[0]["prompt"]
    assert all(s["video_status"] == "done" for s in item["scenes"])
    assert client.get(f"/api/muse-studio/{vid}/scenes/1/clip").is_success
    assert client.get(f"/api/batch-videos/{vid}/video").content[4:8] == b"ftyp"
    assert "Bước chân" in client.get(f"/api/batch-videos/{vid}/subtitles").text
    assert client.put(
        f"/api/muse-studio/{vid}/scenes/2/review", json={"approved": True}
    ).is_success
    assert batch.BATCH_MANAGER.get_video(vid)["scenes"][1]["approved"]


def test_workshop_resumes_script_and_locks_cast(tmp_path, monkeypatch):
    import zipfile

    import studio_workflow as workflow

    store = tmp_path / "_batch_videos"
    store.mkdir()
    for name, path in (
        ("BATCH_DIR", store),
        ("QUEUE_FILE", store / "queue.json"),
        ("QUEUE_BAK_FILE", store / "backup.json"),
    ):
        monkeypatch.setattr(batch, name, path)
    monkeypatch.setattr(batch, "start_batch_worker", lambda: None)
    client = TestClient(app.app)
    catalog = client.get("/api/muse-studio/catalog").json()
    assert [len(g["styles"]) for g in catalog["groups"]] == [5, 6, 5, 4]

    brief = "Giữ hướng nhìn và trang phục của Mai xuyên suốt mọi cảnh trong phim."

    def archive(name, text):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as target:
            target.writestr(name, text)
        return data.getvalue()

    for filename, body in [
        ("brief.txt", brief.encode()),
        ("brief.md", brief.encode()),
        (
            "brief.docx",
            archive("word/document.xml", "<w:p><w:t>" + brief + "</w:t></w:p>"),
        ),
        ("brief.zip", archive("example/SKILL.md", brief)),
    ]:
        resp = client.post(
            "/api/muse-studio/skills/import", files={"file": (filename, body)}
        )
        assert resp.is_success, resp.text
    skill_id = resp.json()["id"]

    groups = []

    async def writer(system, user):
        payload = json.loads(user)
        assert payload["skill"] == brief
        indexes = payload["requested_scene_numbers"]
        groups.append(indexes)
        if len(groups) == 2:
            raise ValueError("Lỗi giữa chừng")
        rows = [
            {
                "index": i,
                "title": "Cảnh " + str(i),
                "prompt": "Mai mở cửa.",
                "voiceover": "Mai trở về.",
            }
            for i in indexes
        ]
        if indexes[0] == 1:
            return {
                "characters": [{"name": "Mai", "description": "Tóc đen, áo nâu"}],
                "scenes": rows,
            }
        assert payload["characters"][0]["name"] == "Mai" and payload["preceding_beats"]
        return rows

    monkeypatch.setattr(workflow, "ask_json", writer)
    data = client.post(
        "/api/muse-studio/workshop",
        json={"topic": "Đường về", "minutes": 1, "seconds": 6, "skill_id": skill_id},
    )
    assert data.is_success, data.text
    vid = data.json()["id"]
    assert data.json()["scenes"] == 10
    batch._process_single_video(vid)
    first = batch.BATCH_MANAGER.get_video(vid)
    assert len([s for s in first["scenes"] if s["prompt"]]) == 6 and first["error"]
    endpoint = f"/api/muse-studio/{vid}/actions"
    req = {"action": "write", "version": first["updated_at"]}
    assert client.post(endpoint, json=req).is_success
    batch._process_single_video(vid)
    second = batch.BATCH_MANAGER.get_video(vid)
    assert all(s["prompt"] for s in second["scenes"]) and not second["error"]
    assert groups[1] == groups[2] == [7, 8, 9, 10]
    assert client.post(endpoint, json=req).status_code == 409
    version = second["updated_at"]
    assert (
        client.post(
            endpoint, json={"action": "image", "indexes": [1], "version": version}
        ).status_code
        == 409
    )

    async def draw(prompt, base, key, target, size):
        assert "Tóc đen, áo nâu" in prompt
        Image.new("RGB", (32, 32), "blue").save(target, "PNG")

    monkeypatch.setattr(batch_engine, "generate_keyframe_image", draw)
    assert client.post(
        endpoint, json={"action": "portraits", "version": version}
    ).is_success
    batch._process_single_video(vid)
    current = batch.BATCH_MANAGER.get_video(vid)
    assert (
        current["cast"][0]["avatar"].startswith("/api/uploads/")
        and not current["error"]
    )
    assert client.post(
        endpoint,
        json={"action": "image", "indexes": [1], "version": current["updated_at"]},
    ).is_success


def test_ask_json_parses_browser_dom_prose_and_favicon_not_404(monkeypatch):
    import studio_workflow as workflow

    client = TestClient(app.app)
    fav = client.get("/favicon.ico")
    assert fav.status_code == 200
    assert "image/svg+xml" in fav.headers["content-type"]

    # 1. Muse Browser DOM innerText with code-block toolbar ("json\nCopy\n") + NBSP + prose
    browser_dom_reply = (
        "Dưới đây là kịch bản phân cảnh [1, 2]:\n"
        "json\nCopy\n"
        '{\u00a0"characters": [{"name": "Trưng Trắc", "description": "Áo giáp đồng, tóc búi cao"}],\n'
        '  "scenes": [\n'
        '    {"index": "1", "title": "Mê Linh rực lửa", "prompt": "Wide shot", "voiceover": "Mùa xuân năm 40.", "dialogue": "Trưng Trắc [offscreen]: Ta lên đường.", "characters": ["Trưng Trắc", "Nghĩa quân quần chúng"],},\n'
        "  ]\n"
        "}\n"
        "Bạn có muốn viết tiếp cảnh sau không?"
    )
    parsed = workflow.parse_llm_json(browser_dom_reply)
    assert isinstance(parsed, dict)
    assert parsed["characters"][0]["name"] == "Trưng Trắc"
    assert parsed["scenes"][0]["title"] == "Mê Linh rực lửa"

    # 2. Empty or pure-prose reply raises clear Vietnamese ValueError instead of JSONDecodeError
    with pytest.raises(ValueError, match="phản hồi rỗng"):
        workflow.parse_llm_json("   \u200b ")
    with pytest.raises(ValueError, match="định dạng JSON kịch bản"):
        workflow.parse_llm_json("Xin lỗi, hệ thống đang bận không thể tạo kịch bản.")

    # 3. End-to-end ask_json + write_beats with noisy Browser reply & unregistered crowd extra
    monkeypatch.setattr(
        batch, "muse_connection", lambda _: ("browser", "https://muse.test", "test-key")
    )
    client_class = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: client_class(
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    200,
                    json={
                        "choices": [
                            {
                                "message": {
                                    "role": "assistant",
                                    "content": browser_dom_reply,
                                }
                            }
                        ]
                    },
                )
            ),
            **kw,
        ),
    )
    video = {
        "id": "bv_test01",
        "visual_style": "cinematic",
        "workshop": {"topic": "Khởi nghĩa Hai Bà Trưng"},
        "clip_audio_mode": "native",
        "cast": [],
        "scenes": [{"index": 1, "duration": 8, "prompt": "", "voiceover": ""}],
    }
    asyncio.run(workflow.write_beats(video, [1]))
    assert video["cast"][0]["name"] == "Trưng Trắc"
    assert video["scenes"][0]["characters"] == ["Trưng Trắc"]
    assert video["scenes"][0]["title"] == "Mê Linh rực lửa"
    assert video["scenes"][0]["dialogue"] == "Trưng Trắc [offscreen]: Ta lên đường."


@pytest.mark.parametrize("provider,seconds", [("browser", 360), ("muse2api", 120)])
def test_script_timeout_matches_gateway_and_allows_response_margin(monkeypatch, provider, seconds):
    import studio_workflow as wf

    monkeypatch.setattr(batch, "muse_connection", lambda _: (provider, "https://muse.test", "fixture"))
    def respond(request):
        assert json.loads(request.content)["timeout"] == seconds
        assert request.extensions["timeout"]["read"] == seconds + 60
        return httpx.Response(504, json={"error": "timeout"})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(respond), **kw))
    with pytest.raises(wf.MuseChatTimeout):
        asyncio.run(wf.ask_json("system", "test"))


def test_workshop_timeout_splits_pending_script_and_reuses_cast(monkeypatch):
    import studio_workflow as wf
    from types import SimpleNamespace

    video = dict(id="bv_test01", visual_style="anime", workshop={"topic": "Clouds", "dialogue_only": True},
                 scenes=[dict(index=i, duration=8, prompt="", voiceover="") for i in (1, 2, 3)],
                 operation=dict(action="write", pending=[1, 2, 3], active=[], errors=[]))
    calls = []
    checkpoints = []

    async def ask(_, user):
        payload = json.loads(user)
        ids = payload["requested_scene_numbers"]
        calls.append(ids.copy())
        if len(ids) > 1:
            raise wf.MuseChatTimeout("504")
        i = ids[0]
        if i > 1:
            assert payload["characters"][0]["name"] == "An"
            assert payload["preceding_beats"][-1]["title"] == str(i-1)
        return {"characters": [{"name": "An", "description": "Áo xanh"}],
                "scenes": [dict(index=i, title=str(i), prompt="An đi qua cầu.", voiceover="", characters=["An"])]}

    def update(_, changes):
        video.update(changes)
        if "scenes" in changes and video.get("operation"):
            checkpoints.append(video["operation"]["pending"].copy())
        return video

    monkeypatch.setattr(wf, "ask_json", ask)
    monkeypatch.setattr(wf, "prune_takes", lambda *_: None)
    monkeypatch.setattr(batch, "BATCH_MANAGER", SimpleNamespace(update_video=update, get_video=lambda _: video))
    wf.run(video)
    assert calls == [[1, 2, 3], [1], [2], [3]]
    assert checkpoints == [[2, 3], [3], []]
    assert video["status"] == "review" and not video["error"]


def test_workshop_retries_invalid_opening_and_keeps_dialogue_without_narration(monkeypatch):
    import studio_workflow as workflow

    scene = {
        "index": 1,
        "title": "Cuộn phim",
        "prompt": "An tìm thấy cuộn phim trong tiệm ảnh.",
        "dialogue": "An [on_screen]: Cuộn phim của mẹ?",
        "characters": ["An"],
    }
    replies = iter([
        [scene],
        {"characters": [{"name": "An", "description": "Áo mưa vàng"}], "scenes": [scene]},
        {"scenes": [{"index": 2, "title": "Phòng tối", "prompt": "An bật đèn.", "voiceover": ""}]},
    ])
    calls = []

    async def ask(system, user):
        calls.append((system, json.loads(user)))
        return next(replies)

    monkeypatch.setattr(workflow, "ask_json", ask)
    video = {
        "visual_style": "cinematic",
        "workshop": {"topic": "Một phim chỉ dùng thoại nhân vật, không lời kể."},
        "scenes": [{"index": i, "duration": 8, "prompt": "", "voiceover": ""} for i in (1, 2)],
    }
    asyncio.run(workflow.write_beats(video, [1]))
    asyncio.run(workflow.write_beats(video, [2]))

    assert len(calls) == 3
    assert "Do not output a bare array" in calls[1][0]
    assert video["cast"][0]["name"] == "An"
    assert video["scenes"][0]["voiceover"] == video["scenes"][1]["voiceover"] == ""
    assert video["scenes"][0]["dialogue"] == "An [on_screen]: Cuộn phim của mẹ?"
    assert calls[2][1]["preceding_beats"][0]["dialogue"] == video["scenes"][0]["dialogue"]


def test_draw_cast_avoids_portrait_filter_and_retries_scenic_fallback(
    tmp_path, monkeypatch
):
    import studio_workflow as workflow

    store = tmp_path / "_batch_videos"
    store.mkdir()
    monkeypatch.setattr(batch, "BATCH_DIR", store)
    monkeypatch.setattr(batch, "QUEUE_FILE", store / "queue.json")
    monkeypatch.setattr(batch, "QUEUE_BAK_FILE", store / "backup.json")
    monkeypatch.setattr(
        batch, "muse_connection", lambda _: ("browser", "https://muse.test", "test-key")
    )

    items = batch.BATCH_MANAGER.add_batch(
        ["Tạo video cuộc khởi nghĩa Hai Bà Trưng"],
        visual_style="3d_pixar",
        auto_run=False,
        extra={
            "guided": True,
            "cast": [
                {
                    "id": "trung_trac",
                    "kind": "character",
                    "name": "Trưng Trắc",
                    "description": (
                        "Chị cả, nữ tướng oai phong. Gương mặt trái xoan, tóc đen búi cao "
                        "cài trâm vàng hình phượng. Mặc áo giáp đỏ thẫm viền vàng, cầm thanh kiếm dài."
                    ),
                    "auto_cast": True,
                }
            ],
        },
    )
    video = items[0]
    attempts = []

    async def fake_generate(prompt, base, key, target, size):
        attempts.append(prompt)
        assert "Single canonical character portrait" not in prompt
        assert "One clearly visible face" not in prompt
        assert "Trưng Trắc" not in prompt
        assert "thanh kiếm dài" not in prompt
        assert "Gương mặt trái xoan" in prompt
        assert "áo giáp đỏ thẫm viền vàng" in prompt
        if len(attempts) == 1:
            raise RuntimeError(
                "Muse chưa tạo được tệp media (I couldn't generate that portrait)"
            )
        Image.new("RGB", (48, 48), "crimson").save(target, "PNG")

    monkeypatch.setattr(batch_engine, "generate_keyframe_image", fake_generate)
    asyncio.run(workflow.draw_cast(video, lambda *_: None))
    assert len(attempts) == 2
    assert "misty river" in attempts[1]
    assert video["cast"][0]["avatar"].startswith("/api/uploads/")


def test_images_use_enabled_muse2api_accounts_and_isolate_failure(
    tmp_path, monkeypatch
):
    import studio_workflow as workflow

    def response(request):
        assert request.url.path == "/admin/accounts"
        return httpx.Response(200, json={"accounts": [{}, {}, {}, {"enabled": False}]})

    client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(response), **kw),
    )
    monkeypatch.setattr(
        batch, "muse_connection", lambda _: ("muse2api", "https://muse.test", "fixture")
    )
    assert asyncio.run(workflow.image_workers(6)) == 3
    assert asyncio.run(workflow.image_workers(2)) == 2
    monkeypatch.setattr(
        batch, "muse_connection", lambda _: ("browser", "https://muse.test", "fixture")
    )
    assert asyncio.run(workflow.image_workers()) == 1

    def pool_response(request):
        assert request.url.path == "/admin/accounts"
        return httpx.Response(
            200,
            json={"pool": True, "ready": True, "accounts": [{}, {}, {}]},
        )

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(pool_response), **kw),
    )
    assert asyncio.run(workflow.image_workers(6)) == 3
    assert asyncio.run(workflow.image_workers(2)) == 2

    async def render():
        all_started = asyncio.Event()
        started = []

        async def produce(video, scene, action, work, progress):
            started.append(work)
            if len(started) == 3:
                all_started.set()
            await asyncio.wait_for(all_started.wait(), timeout=2)
            if scene["index"] == 2:
                raise ValueError("lỗi mô phỏng")
            scene["frame"] = "ready"

        monkeypatch.setattr(workflow, "directory", lambda _: tmp_path)
        monkeypatch.setattr(workflow, "produce", produce)
        video = {"id": "fixture", "scenes": [{"index": i} for i in (1, 2, 3)]}
        errors = await workflow.produce_images(video, [1, 2, 3], None)
        assert len(set(started)) == 3
        assert errors == ["Cảnh 2: lỗi mô phỏng"]
        assert video["scenes"][0]["frame"] == video["scenes"][2]["frame"] == "ready"

    asyncio.run(render())


def test_studio_uses_approved_frame_when_continuity_is_unspecified():
    import studio_workflow as workflow

    previous = {"index": 1, "setting": "Làng — sáng", "last_frame": "previous.jpg"}
    current = {"index": 2, "frame": "approved.webp", "frame_approved": True}
    video = {"id": "fixture", "scenes": [previous, current]}
    assert workflow.studio_opening(video, current) == ("approved.webp", "anchor")
    current["setting"] = "Sân tập — sáng"
    assert workflow.studio_opening(video, current) == ("approved.webp", "anchor")


def test_workshop_dialogue_only_sets_native_audio_and_default_voices(tmp_path, monkeypatch):
    store = tmp_path / "_batch_videos"
    store.mkdir()
    for name, path in (
        ("BATCH_DIR", store),
        ("QUEUE_FILE", store / "queue.json"),
        ("QUEUE_BAK_FILE", store / "backup.json"),
    ):
        monkeypatch.setattr(batch, name, path)
    monkeypatch.setattr(batch, "start_batch_worker", lambda: None)
    monkeypatch.setattr(
        app,
        "load_characters",
        lambda: [
            {
                "id": "luc_than",
                "name": "Lục Thần",
                "description": "Tổng tài vest đen, 29 tuổi",
                "voice": "vi-VN-NamMinhNeural",
                "avatar": "/api/uploads/luc.png",
            },
            {
                "id": "an_nhien",
                "name": "Tô An Nhiên",
                "description": "Nữ kiến trúc sư, 25 tuổi",
                "voice": "vi-VN-HoaiMyNeural",
                "avatar": "/api/uploads/an.png",
            },
        ],
    )
    client = TestClient(app.app)
    resp = client.post(
        "/api/muse-studio/workshop",
        json={
            "topic": "Tổng tài ký hợp đồng nửa đêm",
            "minutes": 1,
            "seconds": 12,
            "cast_ids": ["luc_than", "an_nhien"],
            "dialogue_only": True,
        },
    )
    assert resp.is_success, resp.text
    video = batch.BATCH_MANAGER.get_video(resp.json()["id"])
    assert video["clip_audio_mode"] == "native"
    assert video["muse_narrator"] is None
    assert video["include_subtitles"] is False
    assert video["clip_parallel_mode"] == "segment_parallel"
    assert video["reference_mode"] == "chain"
    assert video["workshop"]["dialogue_only"] is True
    by_name = {c["name"]: c for c in video["cast"]}
    assert by_name["Lục Thần"]["muse_voice"]["voice_id"] == "avocado_v2:MAI_03"
    assert by_name["Lục Thần"]["muse_voice"]["delivery"] == "on_screen"
    assert by_name["Tô An Nhiên"]["muse_voice"]["voice_id"] == "avocado_v2:MAI_01"
    assert by_name["Tô An Nhiên"]["muse_voice"]["delivery"] == "on_screen"


def test_write_beats_dialogue_only_enforces_contract_and_normalizes_short_names(monkeypatch):
    import studio_workflow as workflow

    captured = []

    async def fake_ask(system, user):
        captured.append((system, json.loads(user)))
        if len(captured) == 1:
            return {
                "scenes": [
                    {
                        "index": 1,
                        "title": "Đối chất sảnh tiệc",
                        "prompt": "Warm ballroom at night. Tô An Nhiên replies sharply in a clear young female voice.",
                        "voiceover": "Cô bước lên nói với giọng kiên quyết.",
                        "dialogue": "An Nhiên: Bản vẽ gốc là của tôi!",
                        "characters": ["An Nhiên"],
                        "setting": "Sảnh tiệc đêm",
                    }
                ]
            }
        return {
            "characters": [
                {"name": "Lục Thần", "description": "Tổng tài trẻ mặc vest đen"},
                {"name": "Tô An Nhiên", "description": "Nữ kiến trúc sư blazer trắng"},
            ],
            "scenes": [
                {
                    "index": 1,
                    "title": "Gặp gỡ dưới mưa",
                    "prompt": "Rainy entrance. Lục Thần speaks calmly in a deep resonant male voice.",
                    "voiceover": "Lời kể không được giữ lại.",
                    "dialogue": "Lục Thần [on_screen]: Bản vẽ trên sân khấu là của cô phải không?",
                    "characters": ["Lục Thần"],
                    "setting": "Sảnh mưa đêm",
                }
            ],
        }

    monkeypatch.setattr(workflow, "ask_json", fake_ask)

    video = {
        "visual_style": "cinematic",
        "workshop": {"topic": "Thương chiến hào môn", "dialogue_only": True},
        "clip_audio_mode": "native",
        "muse_narrator": None,
        "cast": [
            {"id": "luc_than", "kind": "character", "name": "Lục Thần", "description": "Tổng tài vest đen"},
            {"id": "an_nhien", "kind": "character", "name": "Tô An Nhiên", "description": "Nữ kiến trúc sư"},
        ],
        "scenes": [{"index": 1, "duration": 8, "prompt": "", "voiceover": ""}],
    }
    asyncio.run(workflow.write_beats(video, [1]))
    system_prompt, user_payload = captured[0]
    assert user_payload["dialogue_only"] is True
    assert "9-13 words" in system_prompt
    assert "voice/tone delivery cue" in system_prompt
    assert video["scenes"][0]["voiceover"] == ""
    assert video["scenes"][0]["characters"] == ["Tô An Nhiên"]
    assert video["scenes"][0]["dialogue"] == "Tô An Nhiên [on_screen]: Bản vẽ gốc là của tôi!"

    inferred_video = {
        "visual_style": "cinematic",
        "workshop": {"topic": "Bản hợp đồng nửa đêm", "dialogue_only": True},
        "clip_audio_mode": "native",
        "muse_narrator": None,
        "cast": [],
        "scenes": [{"index": 1, "duration": 8, "prompt": "", "voiceover": ""}],
    }
    asyncio.run(workflow.write_beats(inferred_video, [1]))
    inferred_by_name = {c["name"]: c for c in inferred_video["cast"]}
    assert inferred_by_name["Lục Thần"]["muse_voice"]["voice_id"] == "avocado_v2:MAI_03"
    assert inferred_by_name["Tô An Nhiên"]["muse_voice"]["voice_id"] == "avocado_v2:MAI_01"
    assert inferred_video["scenes"][0]["voiceover"] == ""


def test_write_beats_cinematic_pacing_cleans_list_dialogue_and_speaker_tag(monkeypatch):
    import studio_workflow as workflow

    seen_payloads = []

    async def fake_ask(system, user):
        payload = json.loads(user)
        seen_payloads.append((system, payload))
        return {
            "scenes": [
                {
                    "index": 1,
                    "title": "Đại sảnh rực sáng",
                    "beat_role": "ESTABLISH_HOOK",
                    "exit_state": "An Nhiên nhìn chằm chằm lên màn hình sân khấu",
                    "prompt": "Wide shot of warm crystal ballroom at night, Tô An Nhiên holding blueprints.",
                    "voiceover": "",
                    "dialogue": ["Tô An Nhiên [on_screen]: Đêm nay, tôi sẽ chứng minh sự thật.']"],
                    "characters": ["Tô An Nhiên"],
                    "setting": "Đại sảnh khách sạn 5 sao buổi tối",
                },
                {
                    "index": 2,
                    "title": "Trình Hạo cướp công",
                    "beat_role": "INCITING_ACTION",
                    "exit_state": "Trình Hạo cầm micro giơ bản vẽ lên cao",
                    "prompt": "Medium shot on stage: VP Trình Hạo holds a microphone pointing at the screen.",
                    "voiceover": "",
                    "dialogue": "Trình Hạo [speaker]: Bản thiết kế này là của chúng tôi.",
                    "characters": ["Trình Hạo"],
                    "setting": "Đại sảnh khách sạn 5 sao buổi tối",
                },
                {
                    "index": 3,
                    "title": "Ánh mắt sững sờ",
                    "beat_role": "REACTION",
                    "exit_state": "An Nhiên siết chặt hồ sơ bước lên bậc thang",
                    "prompt": "Close-up reaction of Tô An Nhiên freezing in shock staring at Trình Hạo.",
                    "voiceover": "",
                    "dialogue": "['An Nhiên [on_screen]: Rõ ràng đó là bản vẽ gốc của tôi!']",
                    "characters": ["An Nhiên"],
                    "setting": "Đại sảnh khách sạn 5 sao buổi tối",
                },
            ]
        }

    monkeypatch.setattr(workflow, "ask_json", fake_ask)

    video = {
        "visual_style": "cinematic",
        "workshop": {"topic": "Bản hợp đồng nửa đêm", "dialogue_only": True},
        "clip_audio_mode": "native",
        "muse_narrator": None,
        "cast": [
            {"id": "an_nhien", "kind": "character", "name": "Tô An Nhiên", "description": "Nữ kiến trúc sư"},
            {"id": "trinh_hao", "kind": "character", "name": "Trình Hạo", "description": "Phó tổng"},
        ],
        "scenes": [{"index": i, "duration": 8, "prompt": "", "voiceover": ""} for i in (1, 2, 3, 4, 5)],
    }
    asyncio.run(workflow.write_beats(video, [1, 2, 3]))

    system_prompt, payload = seen_payloads[0]
    assert "REACTION" in system_prompt
    assert "Visual Baton Pass" in system_prompt
    assert len(payload["beat_plan"]) == 3
    assert payload["beat_plan"][2]["beat_role"] == "REACTION"

    assert video["scenes"][0]["dialogue"] == "Tô An Nhiên [on_screen]: Đêm nay, tôi sẽ chứng minh sự thật."
    assert video["scenes"][1]["dialogue"] == "Trình Hạo [on_screen]: Bản thiết kế này là của chúng tôi."
    assert video["scenes"][2]["dialogue"] == "Tô An Nhiên [on_screen]: Rõ ràng đó là bản vẽ gốc của tôi!"
    assert video["scenes"][2]["beat_role"] == "REACTION"
    assert video["scenes"][1]["exit_state"] == "Trình Hạo cầm micro giơ bản vẽ lên cao"
    assert any("Đổi toàn bộ nhân vật" in w for w in video.get("continuity_warnings", []))


def test_write_beats_v3_applies_guards_and_persists_emotional_state(monkeypatch):
    import studio_workflow as workflow

    async def fake_ask(system, user):
        assert "UNDERSTATED ACTING" in system
        assert "emotional_state" in system
        return {
            "scenes": [
                {
                    "index": 1,
                    "title": "Lời chào dưới mưa",
                    "beat_role": "ESTABLISH_HOOK",
                    "exit_state": "Lục Thần tiến lại gần trước mặt Tô An Nhiên",
                    "emotional_state": "điềm tĩnh quan sát",
                    "prompt": "Grand ballroom indoors: tears streaming, bulging eyes, rain-light flickering across Tô An Nhiên.",
                    "voiceover": "",
                    "dialogue": "Lục Thần [on_screen]: Cô Tô An Nhiên? Tôi đã thấy mọi chuyện.",
                    "characters": ["Lục Thần", "Chú Chu"],
                    "setting": "Đại sảnh khách sạn 5 sao, đêm mưa",
                }
            ]
        }

    monkeypatch.setattr(workflow, "ask_json", fake_ask)
    video = {
        "visual_style": "cinematic",
        "workshop": {"topic": "Tập 1/5", "dialogue_only": True},
        "clip_audio_mode": "native",
        "muse_narrator": None,
        "cast": [
            {"id": "1", "kind": "character", "name": "Lục Thần", "description": "Tổng tài"},
            {"id": "2", "kind": "character", "name": "Chú Chu", "description": "Trợ lý"},
            {"id": "3", "kind": "character", "name": "Tô An Nhiên", "description": "Kiến trúc sư"},
        ],
        "scenes": [{"index": i, "duration": 8, "prompt": "", "voiceover": ""} for i in range(1, 6)],
    }
    asyncio.run(workflow.write_beats(video, [1]))
    sc = video["scenes"][0]
    assert sc["emotional_state"] == "điềm tĩnh quan sát"
    assert sc["characters"] == ["Lục Thần", "Chú Chu", "Tô An Nhiên"]
    assert "trong nhà khô ráo" in sc["setting"]
    assert sc["prompt"].startswith("Dry indoor interior; NO rain falling inside the room.")
    assert "tears streaming" not in sc["prompt"].casefold()
    assert "bulging eyes" not in sc["prompt"].casefold()
