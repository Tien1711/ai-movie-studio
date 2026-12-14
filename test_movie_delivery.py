import subprocess
import asyncio
import time

from PIL import Image
import pytest

import composer
import qc


@pytest.mark.parametrize("mb,expected", [(None,2), (700,1), (1800,1), (2300,2), (9000,4)])
def test_ram_budget(monkeypatch, mb, expected):
    import studio_resources as resources
    monkeypatch.setattr(resources, "free_mb", lambda: mb)
    assert resources.render_slots() == expected


def test_voice_process_timeout_and_cancellation_leave_no_orphans(tmp_path, monkeypatch):
    import tts_manager as tts
    import sys
    original = subprocess.Popen
    children = []
    def slow_worker(cmd, **kwargs):
        proc = original([sys.executable, "-c", "import time; time.sleep(20)"], **kwargs)
        children.append(proc)
        return proc
    monkeypatch.setattr(tts.subprocess, "Popen", slow_worker)
    dest = tmp_path / "existing.mp3"
    dest.write_bytes(b"approved")
    async def check():
        with pytest.raises(asyncio.TimeoutError):
            await tts._synthesize_threaded(tts.VieNeuEngine.synthesize, dest, .15)
        attempt = asyncio.create_task(tts._isolated_voice("vieneu", dest, 15))
        await asyncio.sleep(.1)
        attempt.cancel()
        with pytest.raises(asyncio.CancelledError):
            await attempt
    start = time.monotonic()
    asyncio.run(check())
    assert time.monotonic() - start < 6
    assert len(children) == 2 and all(child.poll() is not None for child in children)
    assert list(tmp_path.iterdir()) == [dest] and dest.read_bytes() == b"approved"


def test_native_cue_window_on_normalized_clip(tmp_path):
    import studio_review as review
    speech = {"score": 85, "segments": [{"start": 2.1, "end": 4.14}]}
    bounds = review.cue_bounds(speech, 6)
    f = tmp_path / "output.srt"
    composer.create_srt([{"voiceover":"Đừng gõ lại.", "_cue_bounds":bounds}], str(f),
                        clip_durations=[6], timeline_offsets=[12], speed_factors=[2])
    assert "00:00:14,000 --> 00:00:16,300" in f.read_text("utf8")
    assert review.cue_bounds(dict(speech,score=30), 6) is None
    assert review.cue_bounds(speech, 3) is None


def test_recovery_receipt_is_scoped_and_requires_original_bytes(tmp_path, monkeypatch):
    import studio_workflow as wf
    from uuid import uuid4
    monkeypatch.setattr(wf.batch, "BATCH_DIR", tmp_path)
    vid = "bv_abc12345"
    wf.directory(vid).mkdir()
    clip = wf.new_asset(vid, "mp4")
    task = str(uuid4())
    clip.write_bytes(b"abc")
    wf.remember_clip(vid, 1, task, clip)
    assert wf.recalled_clip(vid, 1, task) == clip
    assert wf.recalled_clip(vid, 2, task) is None
    assert wf.recalled_clip("bv_abc12346", 1, task) is None
    assert wf.recalled_clip(vid, 1, "../task") is None
    clip.write_bytes(b"xyz")
    assert wf.recalled_clip(vid, 1, task) is None
    clip.unlink()
    assert wf.recalled_clip(vid, 1, task) is None


@pytest.mark.parametrize("setting,workers", [("1",1), ("0",1), ("2",2), ("bad",4), ("64",4)])
def test_export_limits_workers_and_threads(monkeypatch, setting, workers):
    import studio_workflow as wf
    monkeypatch.setattr(wf.studio_resources, "free_mb", lambda: 8192)
    monkeypatch.setenv("STUDIO_EXPORT_WORKERS", setting)
    monkeypatch.setattr(wf.os, "cpu_count", lambda: 24)
    assert wf.export_parallelism(12) == (workers,4)
    assert wf.export_parallelism(1) == (1,4)
    monkeypatch.setattr(wf.os, "cpu_count", lambda: 1)
    assert wf.export_parallelism(12) == (1,1)


@pytest.mark.parametrize("length,expected", [(1.4, "fail"), (2.0, "pass")])
def test_track_shorter_than_container(tmp_path, length, expected):
    path = str(tmp_path / "track.mp4")
    subprocess.run([
        qc._ffmpeg_exe(), "-v", "error", "-f", "lavfi", "-i",
        "testsrc2=size=480x270:rate=24:duration=2", "-f", "lavfi", "-i",
        f"sine=frequency=300:duration={length}", "-c:v", "libx264", "-c:a", "aac", path
    ], check=True)
    result = qc.qc_clip(path, 2)
    assert result["checks"]["audio_duration"] == expected
    assert result["audio_duration_s"] == pytest.approx(length, abs=0.06)
    assert result["passed"] == (expected == "pass"), result


def test_artwork_preserved_across_export(tmp_path):
    cover = tmp_path / "thumbnail.cover.png"
    output = tmp_path / "thumbnail.jpg"
    Image.new("RGB", (1672, 941), "#ab4512").save(cover)
    for _ in range(2):
        composer.generate_smart_thumbnail("unused.mp4", str(output), title="Tập 3")
        with Image.open(output) as result:
            assert result.size == (1280, 720)
            assert result.format == "JPEG"
            assert result.convert("L").getextrema()[1] < 130
    assert cover.exists() and not list(tmp_path.glob("*.tmp"))


@pytest.mark.parametrize("broken", [True, False])
def test_reject_damaged_or_mismatched_artwork(tmp_path, broken, monkeypatch):
    cover = tmp_path / "thumbnail.cover.png"
    if broken:
        cover.write_bytes(b"invalid")
    else:
        Image.new("RGB", (90, 160)).save(cover)
    monkeypatch.setattr(composer, "get_media_duration", lambda _: 0)
    with pytest.raises(ValueError, match="thời lượng"):
        composer.generate_smart_thumbnail("unused.mp4", str(tmp_path / "thumbnail.jpg"))
