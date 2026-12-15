import asyncio
import copy
import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

import app
import batch_video_engine as batch
import short_drama as drama
import studio_workflow as wf
from muse_voice import scene_voice_prompt


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(batch, "BATCH_DIR", tmp_path)
    monkeypatch.setattr(batch, "QUEUE_FILE", tmp_path/"queue.json")
    monkeypatch.setattr(batch, "QUEUE_BAK_FILE", tmp_path/"backup.json")
    monkeypatch.setattr(batch, "start_batch_worker", Mock())
    return TestClient(app.app)


@pytest.fixture
def sample():
    return json.loads((Path(__file__).parent / "studio_examples"/"ben_lau.json").read_text("utf8"))


@pytest.mark.parametrize("n", [1, 2, 3, 4, 5, 6, 8, 9, 12, 15, 23, 30])
def test_single_arc_for_runtime(n):
    plan = drama.schedule([{"index":i+1, "duration":6 if i%2 else 8} for i in range(n)])
    roles = [r["beat_role"] for r in plan]
    assert len(plan) == n and roles[0] == "HOOK"
    assert plan[0]["word_budget"] == "0-13"
    if n > 1:
        assert roles[-1] == "PAYOFF" and plan[1]["word_budget"] == "0-10"
    if n >= 3:
        assert roles.count("CLIMAX") == 1
    if n >= 4:
        assert roles.index("REVERSAL") < roles.index("CLIMAX") < n-1


def test_outline_recovers_once_with_new_route(sample, monkeypatch):
    video = dict(workshop=dict(story_mode="short", topic="Bến Lau"), scenes=[dict(index=1, duration=6)])
    calls = []

    async def ask(prompt, brief):
        calls.append((wf.current_muse_affinity(), prompt, brief))
        if len(calls) == 1:
            raise wf.MuseChatUnavailable("turn missing")
        return sample["arc"]

    monkeypatch.setattr(wf, "ask_json", ask)
    with wf.muse_affinity_scope("bv_aa345678"):
        assert asyncio.run(wf.prepare_story(video))
        assert not asyncio.run(wf.prepare_story(video))
        assert wf.current_muse_affinity() == "bv_aa345678"
    assert len(calls) == 2 and calls[0][1:] == calls[1][1:]
    assert calls[1][0] and calls[0][0] != calls[1][0]
    assert video["workshop"]["arc"] == sample["arc"]


@pytest.mark.parametrize("error,attempts", [(wf.MuseChatTimeout, 2), (ValueError, 1)])
def test_outline_stops_on_exhaustion_or_permanent_error(monkeypatch, error, attempts):
    video = dict(workshop=dict(story_mode="short", topic="Bến Lau"), scenes=[dict(index=1, duration=6)])
    ask = AsyncMock(side_effect=error("provider error"))
    monkeypatch.setattr(wf, "ask_json", ask)
    with pytest.raises(error, match="provider error"):
        asyncio.run(wf.prepare_story(video))
    assert ask.await_count == attempts and "arc" not in video["workshop"]


def test_example_is_local_and_editable(client, monkeypatch):
    api = AsyncMock(side_effect=AssertionError("Example must be offline"))
    monkeypatch.setattr(wf, "ask_json", api)
    res = client.post("/api/muse-studio/examples/ben-lau", json={})
    assert res.is_success
    vid = res.json()["id"]
    v = client.get("/api/batch-videos/"+vid).json()
    assert not v.get("operation") and v["status"] == "draft"
    assert sum(s["duration"] for s in v["scenes"]) == 72
    assert len(v["cast"]) == 3
    for s in v["scenes"]:
        scene_voice_prompt(s, v["cast"], None)
        assert s["staging"] and s["sound"] and s["change"]
        assert s["sound"] in drama.shot_notes(s)
        assert s["sound"] not in drama.shot_notes(s, still=True)
    assert "Đừng gõ lại" in v["scenes"][0]["dialogue"]
    assert not v["scenes"][-1]["dialogue"]
    s = v["scenes"][0]
    edit = client.post("/api/muse-studio/"+vid+"/actions", json=dict(
        version=v["updated_at"], action="edit", indexes=[1], prompt=s["prompt"], duration=6,
        staging="Cận tay", sound="Ba tiếng", change="Mai dừng tay"))
    assert edit.is_success, edit.text
    assert batch.BATCH_MANAGER.get_video(vid)["scenes"][0]["staging"] == "Cận tay"
    batch.start_batch_worker.assert_not_called()
    api.assert_not_awaited()


def test_outline_persisted_across_timeout_and_resume(client, sample, monkeypatch):
    requests = []
    async def writer(system, user):
        data = json.loads(user)
        requests.append(data)
        if "requested_scene_numbers" not in data:
            return sample["arc"]
        assert data["arc"] == sample["arc"]
        if len(requests) == 3:
            raise ValueError("interrupted")
        indexes = data["requested_scene_numbers"]
        assert [b["index"] for b in data["beat_plan"]] == indexes
        return {"characters":sample["characters"], "scenes":[sample["scenes"][i-1] for i in indexes]}
    monkeypatch.setattr(wf, "ask_json", writer)
    response = client.post("/api/muse-studio/workshop", json=dict(
        topic="Chuyện ở bến đò", minutes=1, seconds=6, dialogue_only=True))
    vid = response.json()["id"]
    batch._process_single_video(vid)
    half = batch.BATCH_MANAGER.get_video(vid)
    assert "interrupted" in half["error"]
    assert half["workshop"]["arc"] == sample["arc"]
    assert sum(bool(s["prompt"]) for s in half["scenes"]) == 3
    res = client.post("/api/muse-studio/"+vid+"/actions", json={"version":half["updated_at"], "action":"write"})
    assert res.is_success
    batch._process_single_video(vid)
    final = batch.BATCH_MANAGER.get_video(vid)
    assert not final["error"]
    assert final["scenes"][-1]["beat_role"] == "PAYOFF"
    assert requests[2]["earlier_changes"] == requests[3]["earlier_changes"]
    assert sum("arc" not in p for p in requests) == 1
    assert requests[-1]["arc"]["payoff"] == sample["arc"]["payoff"]


def test_repair_no_filler_and_no_infinite_retry(sample, monkeypatch):
    video = dict(workshop=dict(story_mode="short",topic="Bến",arc=sample["arc"],dialogue_only=True),
                 visual_style="cinematic",scenes=[dict(index=1,duration=6)])
    row = copy.deepcopy(sample["scenes"][0])
    row["dialogue"] = "Mai [on_screen]: Xin chào các bạn"
    ask = AsyncMock(return_value=dict(characters=sample["characters"],scenes=[row]))
    monkeypatch.setattr(wf, "ask_json", ask)
    with pytest.raises(wf.MuseScriptFormatError, match="biến cố"):
        asyncio.run(wf.write_beats(video,[1]))
    assert ask.await_count == 2 and "prompt" not in video["scenes"][0]
    assert "biến cố" in ask.await_args.args[0]


def test_reject_outline_and_repeated_beats(sample):
    with pytest.raises(ValueError):
        drama.validate_outline(dict(sample["arc"], choice=sample["arc"]["stakes"]))
    v = {"scenes":[{"duration":6,"prompt":"shot", "change":sample["scenes"][0]["change"]}]}
    with pytest.raises(ValueError, match="diễn biến mới"):
        drama.check_changes(v,sample["scenes"][:1],True)


def test_take_preserves_direction_for_scene_restore(sample):
    scene = {**sample["scenes"][3], "beat_role": "PRESSURE", "shot_scale": "Insert"}
    previous = wf.take(scene)
    scene.update(staging="New angle", change="Modified action", sound="New sound")
    scene.update(previous)
    for key in ("staging", "sound", "change", "exit_state"):
        assert scene[key] == sample["scenes"][3][key]
    assert scene["shot_scale"] == "Insert" and scene["beat_role"] == "PRESSURE"

