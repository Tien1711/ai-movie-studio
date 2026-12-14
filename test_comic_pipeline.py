import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

from PIL import Image
import pytest

import comic_pipeline as comic
import studio_workflow as wf


def panel(box, lines=()):
    return {
        "box": box,
        "action": "Linh holds up the lantern.",
        "narration": "",
        "setting": "Harbor",
        "characters": ["Linh"],
        "lines": list(lines),
    }


def page(panels, colors, setting_colors):
    return {
        "panels": panels,
        "characters": [{"name": "Linh", "appearance": "Short dark hair", "colors": colors, "voice": "female"}],
        "settings": [{"name": "Harbor", "colors": setting_colors}],
    }


def test_comic_reading_order_dialogue_and_palette_precedence():
    source = Image.new("RGB", (200, 300), "gray")
    dialogue = [
        {"speaker": "linh", "text": "Khoan đã!"},
        {"speaker": None, "text": "Có ai ở đó không?"},
        {"speaker": "Linh", "text": "Là tôi đây."},
    ]
    data = page([panel([.5, 0, 1, 1], dialogue), panel([0, 0, .5, 1])], "yellow coat", "gray stone")
    shots, cast, settings = comic.parse_page(data, source, 1, [], {}, "NarratorVoice")
    assert [shot["comic_panel_box"][0] for _, shot in shots] == [.5, 0]
    assert not shots[0][1]["comic_source_color"]
    assert shots[0][1]["dialogue"] == "Linh: Khoan đã!\nLinh: Là tôi đây."
    voices = wf.comic_speech_segments({"cast": cast, "voice": "NarratorVoice"}, shots[0][1])
    assert [line["text"] for line in voices] == [line["text"] for line in dialogue]
    assert [line["voice"] for line in voices] == ["vi-VN-HoaiMyNeural", "NarratorVoice", "vi-VN-HoaiMyNeural"]

    colored = Image.new("RGB", (200, 300), "navy")
    corrected = page([panel([0, 0, 1, 1])], "blue coat", "red stone")
    corrected["characters"][0]["colors"] = {"coat": "blue coat"}
    corrected["settings"][0]["colors"] = ["red stone"]
    shots, cast, settings = comic.parse_page(corrected, colored, 2, cast, settings, "NarratorVoice")
    assert shots[0][1]["comic_source_color"]
    assert "blue coat" in cast[0]["description"]
    assert "red stone" in settings["harbor"]["colors"]
    _, cast, settings = comic.parse_page(data, source, 3, cast, settings, "NarratorVoice")
    assert "blue coat" in cast[0]["description"]
    assert "red stone" in settings["harbor"]["colors"]


def test_chat_preserves_unescaped_dialogue_quotes_without_accepting_partial_pages():
    expected = [{"lines": [{"text": 'Chữ "HAKI" trong lời thoại.', "speaker": None}]}, {"lines": []}]
    reply = json.dumps(expected, ensure_ascii=False).replace('\\"HAKI\\"', '"HAKI"')
    assert comic.parse_vision_rows(reply) == expected
    with pytest.raises(ValueError, match="chưa hoàn chỉnh"):
        comic.parse_vision_rows(reply.rsplit(",", 1)[0])


def test_comic_vision_retries_temporary_browser_failure_but_not_bad_content(monkeypatch):
    panels = [panel([0, 0, 1, 1])]
    replies = iter([wf.MuseChatUnavailable("browser disconnected"), panels])
    affinities = []

    async def reply(*args, **kwargs):
        affinities.append(wf.current_muse_affinity())
        result = next(replies)
        if isinstance(result, Exception):
            raise result
        return result

    provider = AsyncMock(side_effect=reply)
    sleep = AsyncMock()
    monkeypatch.setattr(wf, "ask_json", provider)
    monkeypatch.setattr(wf.asyncio, "sleep", sleep)
    progress = []
    cancel = SimpleNamespace(is_set=lambda: False)
    with wf.muse_affinity_scope("bv_film"):
        result, affinity = asyncio.run(wf.ask_comic_vision(
            "read panels", "page 12", "reference", 12, lambda *step: progress.append(step), cancel, "first"
        ))
        assert result == panels
        assert affinities == ["first", affinity] and affinity != "first"
        assert wf.current_muse_affinity() == "bv_film"
    assert provider.await_count == 2
    assert provider.await_args_list[0] == provider.await_args_list[1]
    assert progress[0][0] == 12
    sleep.assert_awaited_once_with(4)

    provider.reset_mock(side_effect=True)
    provider.side_effect = ValueError("Invalid panel data")
    with pytest.raises(ValueError, match="Invalid panel data"):
        asyncio.run(wf.ask_comic_vision("read", "page 12", "reference", 12, lambda *_: None, cancel, "first"))
    assert provider.await_count == 1


def test_comic_worker_resumes_page_checkpoints_then_renders_every_panel(tmp_path, monkeypatch):
    vid = "bv_12345678"
    monkeypatch.setattr(wf.batch, "BATCH_DIR", tmp_path)
    (tmp_path / vid).mkdir()
    video = {
        "id": vid, "title": "A chapter", "voice": "NarratorVoice", "comic_pages": ["first", "second"],
        "comic_pages_done": 0, "scenes": [{"index": 1}, {"index": 2}],
    }
    updates = []

    def update(_, data):
        updates.append(data)
        return True

    monkeypatch.setattr(wf.batch, "BATCH_MANAGER", SimpleNamespace(update_video=update))
    receipts = []

    def download(url):
        receipts.append(url)
        return comic.image_uri([Image.new("RGB", (200, 200), "gray")])

    monkeypatch.setattr(wf.media, "_browser_image_from_url", download)
    first = page([panel([.5, 0, 1, 1]), panel([0, 0, .5, 1])], "red coat", "gray stone")
    second = page([dict(panel([0, 0, 1, 1]), setting="Market")], "red coat", "gray stone")
    profiles = [
        *(dict(profile, kind="character") for profile in first["characters"]),
        *(dict(profile, kind="setting") for profile in first["settings"]),
    ]
    provider = AsyncMock(side_effect=[
        first["panels"], profiles, second["panels"], ValueError("Vision timed out"),
        [{"kind": "setting", "name": "Market", "colors": "red stalls"}],
    ])
    monkeypatch.setattr(wf, "ask_json", provider)
    progress = lambda *_: None
    with pytest.raises(ValueError, match="timed out"):
        asyncio.run(wf.analyze_comic_pages(video, progress))
    assert video["comic_pages_done"] == 1
    assert len(video["scenes"]) == 2
    detection = tmp_path / vid / "comic_pages" / "002.panels.json"
    assert detection.is_file()

    async def color(_, shot, *args):
        assert wf.asset_path(vid, shot["comic_panel"]).is_file()
        shot.update(frame_approved=True, frame=shot["comic_panel"])

    async def render(_, shot, action, *args):
        assert action == "clip"
        shot.update(clip="new.mp4", qc={"passed": True})

    monkeypatch.setattr(wf, "color_comic_panel", color)
    monkeypatch.setattr(wf, "produce", render)
    export = AsyncMock(return_value={"ok": True})
    monkeypatch.setattr(wf, "export", export)
    assert asyncio.run(wf.render_comic(video, {}, tmp_path, progress)) == {"ok": True}
    assert receipts == ["first", "second"]
    assert not detection.exists()
    assert provider.await_count == 5
    assert [(s["comic_page"], s["comic_panel_number"]) for s in video["scenes"]] == [(1, 1), (1, 2), (2, 1)]
    assert all(s["approved"] for s in video["scenes"])
    assert export.await_args.args[1]["action"] == "narrated"
    video["clip_audio_mode"] = "native"
    assert asyncio.run(wf.render_comic(video, {}, tmp_path, progress)) == {"ok": True}
    assert export.await_args.args[1]["action"] == "compose"


def test_comic_keyframe_keeps_original_panel_and_rejects_color_drift(tmp_path, monkeypatch):
    vid = "bv_12345678"
    monkeypatch.setattr(wf.batch, "BATCH_DIR", tmp_path)
    (tmp_path / vid).mkdir()
    source, previous = [wf.new_asset(vid, "webp") for _ in range(2)]
    Image.new("RGB", (80, 120), "gray").save(source)
    Image.new("RGB", (80, 120), "red").save(previous)
    current = {
        "index": 2, "comic_panel": source.name, "comic_source_color": False,
        "prompt": "Linh holds a lantern", "setting": "Harbor", "characters": ["Linh"],
    }
    video = {
        "id": vid, "aspect_ratio": "9:16",
        "cast": [{"name": "Linh", "description": "Red coat with gold trim"}],
        "comic_settings": {"harbor": {"name": "Harbor", "colors": "Blue brick walls"}},
        "scenes": [
            {"index": 1, "comic_panel": source.name, "frame": previous.name, "frame_approved": True, "characters": ["Linh"]},
            current,
        ],
    }
    monkeypatch.setattr(wf.batch, "muse_connection", lambda _: ("browser", "http://muse.test", "test-key"))
    updates = {}
    monkeypatch.setattr(wf.batch, "BATCH_MANAGER", SimpleNamespace(update_video=lambda _, data: updates.update(data)))

    async def generate(prompt, url, key, output, aspect, reference):
        assert "Red coat with gold trim" in prompt and "Blue brick walls" in prompt
        assert "identity/color guides only" in prompt
        assert reference.startswith("data:image/jpeg;base64,")
        Image.new("RGB", (80, 120), "blue").save(output, format="PNG")

    monkeypatch.setattr(wf.media, "generate_keyframe_image", generate)
    monkeypatch.setattr(wf, "ask_json", AsyncMock(return_value={"score": 55, "issues": ["Áo đổi màu"]}))
    with pytest.raises(ValueError, match="Áo đổi màu"):
        asyncio.run(wf.color_comic_panel(video, current, tmp_path, lambda *_: None))
    assert current["frame_approved"] is False
    assert current["comic_panel"] == source.name
    assert wf.asset_path(vid, updates["scenes"][1]["frame"]).is_file()


def test_plain_text_tagged_vision_blocks_avoid_json_and_parse_cleanly():
    assert "json" not in comic.PAGE_INSTRUCTIONS.lower()
    assert "json" not in comic.PROFILE_INSTRUCTIONS.lower()

    panel_reply = (
        "PANEL\n"
        "BOX: 0.0, 0.0, 1.0, 1.0\n"
        "SETTING: Elbaf Stormy Battlefield\n"
        "CHARACTERS: Loki, Luffy\n"
        "ACTION: Giant black dragon roars beneath lightning while Luffy leaps above.\n"
        "NARRATION: Con rồng đen khổng lồ gầm vang giữa sấm sét.\n"
        'LINE: Loki => "LOKI"!!!\n'
        "LINE: Unknown => Cẩn thận phía trên!\n"
        "END_PANEL\n"
    )
    rows = comic.parse_vision_rows(panel_reply)
    assert len(rows) == 1
    assert rows[0]["box"] == [0.0, 0.0, 1.0, 1.0]
    assert rows[0]["characters"] == ["Loki", "Luffy"]
    assert rows[0]["lines"] == [
        {"speaker": "Loki", "text": '"LOKI"!!!'},
        {"speaker": None, "text": "Cẩn thận phía trên!"},
    ]

    profile_reply = (
        "CHARACTER\n"
        "NAME: Loki\n"
        "APPEARANCE: Giant horned dragon with jagged spines.\n"
        "COLORS: jet black scales, cream belly\n"
        "VOICE: male\n"
        "END_ITEM\n"
        "SETTING_PROFILE\n"
        "NAME: Elbaf Stormy Battlefield\n"
        "COLORS: dark storm clouds, white lightning\n"
        "END_ITEM\n"
    )
    profiles = comic.parse_vision_rows(profile_reply)
    assert profiles == [
        {
            "kind": "character",
            "name": "Loki",
            "appearance": "Giant horned dragon with jagged spines.",
            "colors": "jet black scales, cream belly",
            "voice": "male",
        },
        {
            "kind": "setting",
            "name": "Elbaf Stormy Battlefield",
            "colors": "dark storm clouds, white lightning",
        },
    ]


def test_color_comic_panel_softens_and_recovers_on_muse_refusal(tmp_path, monkeypatch):
    vid = "bv_87654321"
    monkeypatch.setattr(wf.batch, "BATCH_DIR", tmp_path)
    (tmp_path / vid).mkdir()
    panel_file = wf.new_asset(vid, "webp")
    Image.new("RGB", (80, 120), "gray").save(panel_file)
    scene = {
        "index": 2,
        "comic_panel": panel_file.name,
        "comic_source_color": False,
        "prompt": "Cận cảnh một cánh tay đang bốc cháy giơ lên trong khung hẹp.",
        "setting": "Rừng đêm",
        "characters": [],
    }
    video = {"id": vid, "aspect_ratio": "9:16", "cast": [], "comic_settings": {}, "scenes": [scene]}
    monkeypatch.setattr(wf.batch, "muse_connection", lambda _: ("browser", "http://muse.test", "test-key"))
    monkeypatch.setattr(wf.batch, "BATCH_MANAGER", SimpleNamespace(update_video=lambda *_: True))

    calls = []

    async def fake_gen(prompt, url, key, output, aspect, reference):
        calls.append((prompt, reference is not None))
        if len(calls) <= 2:
            raise RuntimeError("Lỗi sinh ảnh keyframe: Muse chưa tạo được tệp media (Mình không làm được ảnh này.)")
        Image.new("RGB", (80, 120), "orange").save(output, format="PNG")

    monkeypatch.setattr(wf.media, "generate_keyframe_image", fake_gen)
    asyncio.run(wf.color_comic_panel(video, scene, tmp_path, lambda *_: None))
    assert len(calls) == 3
    assert "tỏa hào quang năng lượng vàng rực" in calls[1][0]
    assert calls[2][1] is False  # fell back to text-only safe manga keyframe when raw crop was refused
    assert scene["frame_approved"] is True


def test_render_comic_blocks_failed_color_review_and_duration(tmp_path, monkeypatch):
    vid = "bv_87654322"
    monkeypatch.setattr(wf.batch, "BATCH_DIR", tmp_path)
    (tmp_path / vid).mkdir()
    panel_file = wf.new_asset(vid, "webp")
    Image.new("RGB", (80, 120), "gray").save(panel_file)
    scene = {
        "index": 2,
        "comic_panel": panel_file.name,
        "comic_source_color": False,
        "prompt": "Cận cảnh một cánh tay.",
        "setting": "Rừng đêm",
        "characters": [],
    }
    video = {
        "id": vid, "title": "Test", "aspect_ratio": "9:16", "voice": "Narrator",
        "cast": [], "comic_settings": {}, "comic_pages": ["p1"], "comic_pages_done": 1,
        "scenes": [scene],
    }
    monkeypatch.setattr(wf.batch, "muse_connection", lambda _: ("browser", "http://muse.test", "test-key"))
    monkeypatch.setattr(wf.batch, "BATCH_MANAGER", SimpleNamespace(update_video=lambda *_: True))

    async def fake_gen(prompt, url, key, output, aspect, reference):
        Image.new("RGB", (80, 120), "orange").save(output, format="PNG")

    async def fake_produce(_, shot, action, *args):
        shot.update(
            clip="clip.mp4",
            qc={
                "passed": False,
                "checks": {"duration": "fail", "resolution": "pass", "fps": "pass", "black": "pass", "freeze": "pass"},
                "issues": ["Sai thời lượng: thực tế 10.0s, kỳ vọng 8.0s"],
            },
        )

    monkeypatch.setattr(wf.media, "generate_keyframe_image", fake_gen)
    monkeypatch.setattr(wf, "ask_json", AsyncMock(return_value={"score": 60, "issues": ["Nền trắng bị đổi màu"]}))
    monkeypatch.setattr(wf, "produce", fake_produce)
    monkeypatch.setattr(wf, "export", AsyncMock(return_value={"ok": True}))

    with pytest.raises(ValueError, match="khung màu"):
        asyncio.run(wf.render_comic(video, {}, tmp_path, lambda *_: None))
    assert scene["frame_approved"] is False
    assert scene["visual_qc"]["passed"] is False
    scene["frame_approved"] = True
    with pytest.raises(ValueError, match="lỗi kỹ thuật"):
        asyncio.run(wf.render_comic(video, {}, tmp_path, lambda *_: None))
    assert not scene.get("approved")
    wf.export.assert_not_awaited()


@pytest.mark.parametrize("valid", [False, True])
def test_render_comic_falls_back_to_ken_burns_on_clip_refusal(tmp_path, monkeypatch, valid):
    vid = "bv_87654323"
    monkeypatch.setattr(wf.batch, "BATCH_DIR", tmp_path)
    (tmp_path / vid).mkdir()
    frame_file = wf.new_asset(vid, "webp")
    Image.new("RGB", (80, 120), "blue").save(frame_file)
    scene = {
        "index": 14,
        "comic_panel": frame_file.name,
        "frame": frame_file.name,
        "frame_approved": True,
        "prompt": "Cận cảnh Loki.",
        "duration": 8,
    }
    video = {
        "id": vid, "title": "Test", "aspect_ratio": "9:16", "voice": "Narrator",
        "cast": [], "comic_settings": {}, "comic_pages": ["p1"], "comic_pages_done": 1,
        "scenes": [scene],
    }
    monkeypatch.setattr(wf.batch, "BATCH_MANAGER", SimpleNamespace(update_video=lambda *_: True))
    monkeypatch.setattr(
        wf,
        "produce",
        AsyncMock(side_effect=RuntimeError("[Cảnh 14] Muse2API báo thất bại: Muse chưa tạo được tệp media (không tạo được)")),
    )

    def fake_ken_burns(img_path, audio_path, duration, aspect_ratio, out_clip_path):
        out_clip_path.write_bytes(b"fake-mp4")
        return True

    monkeypatch.setattr(wf.batch, "_convert_image_and_audio_to_clip", fake_ken_burns)
    monkeypatch.setattr(wf, "export", AsyncMock(return_value={"ok": True}))

    if not valid:
        with pytest.raises(ValueError, match="lỗi kỹ thuật"):
            asyncio.run(wf.render_comic(video, {}, tmp_path, lambda *_: None))
        assert not scene["qc"]["passed"] and not scene.get("approved")
        wf.export.assert_not_awaited()
        return
    monkeypatch.setattr(wf.qc, "qc_clip", lambda *_: {"passed": True, "checks": {}, "issues": []})
    assert asyncio.run(wf.render_comic(video, {}, tmp_path, lambda *_: None)) == {"ok": True}
    assert scene["clip"].endswith(".mp4")
    assert scene["approved"] is True



