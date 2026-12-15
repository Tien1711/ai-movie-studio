import asyncio
import copy
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from PIL import Image
import pytest

import qc
import studio_production as prod
import studio_review as review
import studio_routes as routes
import studio_workflow as wf


@pytest.fixture()
def job(monkeypatch, tmp_path):
    vid = "bv_aa345678"
    (tmp_path / vid / "media").mkdir(parents=True)
    scene = dict(index=1, prompt="An empty pier", frame="a"*32+".webp", frame_approved=True,
                 voiceover="", characters=[], duration=8, dialogue="", setting="Bến", approved=False)
    v = dict(id=vid, guided=True, status="review", updated_at=1, scenes=[scene],
             title="Bến Lau", clip_audio_mode="native", cast=[], series_title="Bến Lau",
             aspect_ratio="16:9", clip_parallel_mode="full_parallel")
    def save(_, updates):
        v.update(copy.deepcopy(updates))
        return v
    manager = SimpleNamespace(get_video=lambda _: copy.deepcopy(v), update_video=save)
    monkeypatch.setattr(wf.batch, "BATCH_MANAGER", manager)
    monkeypatch.setattr(wf.batch, "BATCH_DIR", tmp_path)
    monkeypatch.setattr(wf.batch, "active_muse_provider", lambda: "browser")
    monkeypatch.setattr(wf.batch, "start_batch_worker", Mock())
    monkeypatch.setattr(wf, "image_workers", AsyncMock(return_value=1))
    monkeypatch.setattr(wf, "export", AsyncMock(return_value=dict(passed=True)))
    monkeypatch.setattr(review, "audit", AsyncMock(return_value=dict(
        passed=True, technical=dict(passed=True), issues=[])))
    async def produce(video, shot, action, tmp, progress):
        assert action == "clip"
        progress(1, "submitted", {"browser_task": "confirmed"})
        assert v["operation"]["inflight"]["1"]["task"] == "confirmed"
        shot.update(clip="b"*32+".mp4", clip_frame=shot["frame"])
    monkeypatch.setattr(wf, "produce", AsyncMock(side_effect=produce))
    return v


def queue(v, **overrides):
    args = dict(version=1, mode="produce", motion_check=True, cover=False, budget=1)
    prod.enqueue(wf, v["id"], routes.ProductionRequest(**{**args, **overrides}))


@pytest.mark.parametrize("recover", [True, False])
def test_batch_timeout_preserves_completed_writing(job, monkeypatch, recover):
    job["workshop"] = {"topic": "Bến Lau"}
    scene = job["scenes"][0]
    job["scenes"] = [dict(scene, index=i, prompt=scene["prompt"] if i == 2 else "",
                          clip="c"*32+".mp4", clip_frame=scene["frame"]) for i in range(1, 6)]
    calls = []

    async def write(video, indexes):
        calls.append(list(indexes))
        if len(indexes) > 1 or not recover:
            raise wf.MuseChatTimeout("timeout")
        video["scenes"][indexes[0]-1]["prompt"] = "written"

    monkeypatch.setattr(wf, "write_beats", write)
    queue(job, budget=0)
    wf.run(copy.deepcopy(job))
    assert job["scenes"][1]["prompt"] == "An empty pier"
    assert [e["stage"] for e in job["production_report"]["events"]].count("write_retry") == 1
    wf.produce.assert_not_awaited()
    if recover:
        assert calls == [[1, 3, 4], [1], [3], [4], [5]]
        assert job["status"] == "completed"
        assert all(s["prompt"] for s in job["scenes"])
    else:
        assert calls == [[1, 3, 4], [1]]
        assert job["status"] == "review"
        wf.export.assert_not_awaited()


def test_complete_job_records_budget_and_approval(job):
    queue(job)
    wf.run(copy.deepcopy(job))
    assert job["status"] == "completed" and job["operation"] is None
    assert job["production_report"]["counts"] == {"clip": 1}
    assert job["scenes"][0]["approved"]
    wf.export.assert_awaited_once()


def test_review_existing_takes_never_requires_or_bills_for_portraits(job, monkeypatch):
    job["cast"] = [dict(name="Mai", auto_cast=True)]
    s = job["scenes"][0]
    s.update(clip="c"*32+".mp4", clip_frame=s["frame"])
    monkeypatch.setattr(wf, "draw_cast", AsyncMock())
    queue(job, budget=0)
    wf.run(copy.deepcopy(job))
    assert job["status"] == "completed"
    assert job["production_report"]["counts"] == {}
    wf.draw_cast.assert_not_awaited()
    wf.produce.assert_not_awaited()


def test_restart_polls_saved_task_without_charging_twice(job):
    queue(job)
    job["operation"].update(active=[1], counts={"clip": 1},
                            inflight={"1": {"stage":"clip","task":"confirmed"}})
    wf.run(copy.deepcopy(job))
    assert wf.produce.await_args.args[0]["operation"]["browser_tasks"]["1"] == "confirmed"
    assert job["production_report"]["counts"]["clip"] == 1
    assert job["status"] == "completed"


def test_unconfirmed_restart_blocks_resubmit(job):
    queue(job)
    job["operation"]["inflight"]["1"] = {"stage": "clip"}
    wf.run(copy.deepcopy(job))
    assert job["status"] == "review" and job["production_pending"]
    wf.produce.assert_not_awaited()
    wf.export.assert_not_awaited()
    with pytest.raises(ValueError, match="chưa rõ"):
        queue(job)


def test_review_resumes_confirmed_task_with_zero_new_budget(job):
    async def timeout(video, scene, action, tmp, progress):
        progress(1, "submitted", {"browser_task": "confirmed"})
        raise TimeoutError("interrupted")
    original = wf.produce.side_effect
    wf.produce.side_effect = timeout
    queue(job)
    wf.run(copy.deepcopy(job))
    assert job["production_pending"]["1"]["task"] == "confirmed"
    wf.produce.side_effect = original
    queue(job, budget=0)
    wf.run(copy.deepcopy(job))
    assert wf.produce.await_args.args[0]["operation"]["browser_tasks"] == {"1":"confirmed"}
    assert job["production_report"]["counts"] == {} and not job["production_pending"]
    assert job["status"] == "completed"


@pytest.mark.parametrize("field", ["prompt", "exit_state"])
def test_never_reattach_an_old_clip_to_modified_scene(job, field):
    scene = job["scenes"][0]
    job["production_pending"] = {"1":dict(task="confirmed", stage="clip",
                                           signature=prod.input_signature(job, scene))}
    scene[field] = "An entirely new shot"
    with pytest.raises(ValueError, match="đã thay đổi"):
        queue(job)
    wf.produce.assert_not_awaited()


def test_production_preflight_requires_fresh_results_after_restart():
    from scripts.check_muse_ready import delivery_errors
    now = 5000000
    event = dict(ok=True, version="target", finished_ms=now)
    profiles = [dict(name=str(i), ready=True, muse_tabs=1, last_delivery=dict(video=dict(event))) for i in range(5)]
    pool = dict(profiles=profiles, queued=0)
    assert delivery_errors(pool, "target", now)  # no image review
    profiles[1]["last_delivery"]["vision"] = dict(event)
    assert delivery_errors(pool, "target", now) == []
    for count in (None, 0, 2, True):
        profiles[0]["muse_tabs"] = count
        assert delivery_errors(pool, "target", now)
    profiles[0]["muse_tabs"] = 1
    assert delivery_errors(pool, "updated", now)
    assert delivery_errors(pool, "target", now + 3600001)
    profiles[4]["last_delivery"]["video"]["ok"] = False
    assert delivery_errors(pool, "target", now)


def test_lost_vision_rechecks_same_sheet_without_retrying_negative_review(monkeypatch):
    routes_seen = []
    verdict = dict(passed=False, score=54, issues=["Sai áo"])

    async def vision(system, user, reference_image):
        routes_seen.append(wf.current_muse_affinity())
        assert (system, user, reference_image) == ("review", "shot", "sheet")
        if len(routes_seen) == 1:
            raise wf.MuseChatUnavailable("lost turn")
        return verdict

    monkeypatch.setattr(wf, "ask_json", vision)
    with wf.muse_affinity_scope("bv_aa345678"):
        result = asyncio.run(wf.ask_vision_json("review", "shot", reference_image="sheet"))
        assert wf.current_muse_affinity() == "bv_aa345678"
    assert result == verdict and len(routes_seen) == 2
    assert routes_seen[1] and routes_seen[0] != routes_seen[1]


@pytest.mark.parametrize("error,count", [(wf.MuseChatTimeout, 2), (ValueError, 1)])
def test_vision_retry_is_bounded_and_never_retries_auth(monkeypatch, error, count):
    ask = AsyncMock(side_effect=error("unavailable"))
    monkeypatch.setattr(wf, "ask_json", ask)
    with pytest.raises(error, match="unavailable"):
        asyncio.run(wf.ask_vision_json("review", "shot", reference_image="sheet"))
    assert ask.await_count == count


def test_missing_vision_preserves_other_results(monkeypatch):
    technical = dict(passed=True, issues=[], has_audio=True, duration_s=8)
    monkeypatch.setattr(qc, "qc_clip", lambda *args: technical)
    monkeypatch.setattr(review, "inspect_motion", AsyncMock(side_effect=TimeoutError("Vision timeout")))
    monkeypatch.setattr(review, "speech_check", lambda *args: dict(passed=True, transcript=""))
    monkeypatch.setattr(review, "spoken", lambda *args: "")
    engine = SimpleNamespace(asset_path=lambda v, token: token, ask_vision_json=AsyncMock())
    scene = dict(index=1, clip="clip.mp4", frame="frame.jpg")
    result = asyncio.run(review.audit(dict(id="v", scenes=[scene]), scene,
                                      dict(motion_check=True, speech_check=True), engine))
    assert result["technical"]["passed"] and result["speech"]["passed"]
    assert not result["passed"] and result["motion"]["passed"] is None


def test_audit_never_replaces_final_or_approval(job):
    job.update(status="completed", final_video_url="/old.mp4", inspection={"old":True})
    job["scenes"][0].update(approved=True, clip="c"*32+".mp4")
    original = copy.deepcopy(job["scenes"])
    review.audit.side_effect = ValueError("Vision timeout")
    queue(job, mode="audit", motion_check=False)
    wf.run(copy.deepcopy(job))
    assert job["final_video_url"] == "/old.mp4" and job["scenes"] == original
    assert job["status"] == "completed" and not job["production_report"]["passed"]
    wf.export.assert_not_awaited()


def test_budget_limit_prevents_any_dispatch(job):
    queue(job, budget=0)
    wf.run(copy.deepcopy(job))
    assert "hạn mức" in job["production_report"]["scenes"]["1"]["error"]
    wf.produce.assert_not_awaited()
    wf.export.assert_not_awaited()


@pytest.mark.parametrize("retry,budget,attempts", [(0,2,1), (1,1,1), (1,2,2)])
def test_motion_retry_only_within_authorized_budget(job, retry, budget, attempts):
    review.audit.side_effect = [dict(passed=False, technical={"passed":True},
                                   motion={"passed": False}, issues=["Sai áo"]),
                                dict(passed=True, technical={"passed":True}, issues=[])]
    queue(job, retries=retry, budget=budget)
    wf.run(copy.deepcopy(job))
    assert wf.produce.await_count == attempts
    assert wf.export.await_count == attempts - 1
    assert "Sai áo" not in wf.produce.await_args_list[0].args[0]["director_notes"]
    if attempts == 2:
        assert "AVOID (not actions to perform): Sai áo" in wf.produce.await_args.args[0]["director_notes"]


def test_different_transcript_never_reorders_a_video(job):
    review.audit.return_value = dict(passed=False, technical={"passed":True},
                                     speech={"passed":False}, motion={"passed":False}, issues=["Sai câu"])
    queue(job, retries=2, budget=3)
    wf.run(copy.deepcopy(job))
    assert wf.produce.await_count == 1
    wf.export.assert_not_awaited()


def test_series_cast_uses_independent_copies(job):
    job["scenes"][0].update(frame=None)
    b = dict(id="bv_other", series_title="Bến Lau", cast=[dict(name="Mai", muse_voice={"speed":1})])
    new = prod.series_cast(job, b)
    new[0]["muse_voice"]["speed"] = 2
    assert b["cast"][0]["muse_voice"]["speed"] == 1
    with pytest.raises(ValueError):
        prod.series_cast(job, dict(b, series_title="Other"))


def test_voice_words_preserve_tones():
    assert review.compare_dialogue("Cha ơi!", "CHA ƠI.")["passed"]
    assert not review.compare_dialogue("Cha ơi!", "Chà ơi!")["passed"]
    assert not review.compare_dialogue("Cha ơi!", "")["passed"]


def test_trim_never_loses_a_line():
    speech = dict(passed=True, expected="Đừng gõ lại", score=100,
                  segments=[dict(start=6.55,end=8.9)])
    assert review.trim_start(speech, 10, 6) == 4
    assert review.trim_start(dict(speech,passed=False), 10, 6) is None
    assert review.trim_start(speech, 10, 2) is None
    assert review.trim_start(dict(speech,segments=[]), 10, 6) is None


def test_native_trim_preserves_take_and_rechecks_before_export(job, monkeypatch):
    monkeypatch.setattr(review, "asr_available", lambda: True)
    trim = Mock(return_value=dict(passed=True,has_audio=True))
    monkeypatch.setattr(review, "trim_native", trim)
    monkeypatch.setattr(wf.media, "extract_last_frame", lambda *args: True)
    first = dict(passed=False,technical=dict(duration_s=10,checks={"duration":"fail"}),
                 speech=dict(passed=True, expected="An", score=100,segments=[dict(start=6,end=9)]),
                 issues=["too long"])
    review.audit.side_effect = [first,dict(passed=True,technical=dict(passed=True),issues=[])]
    queue(job,speech_check=True)
    wf.run(copy.deepcopy(job))
    assert review.audit.await_count == 2 and trim.call_count == 1
    assert job["scenes"][0]["previous_take"]["clip"] == "b"*32+".mp4"
    assert job["status"] == "completed" and wf.produce.await_count == 1


@pytest.mark.parametrize("check,available,expected", [(False,True,1),(True,False,1),(True,True,2)])
def test_only_retry_confirmed_missing_speech_under_budget(job, monkeypatch, check, available, expected):
    monkeypatch.setattr(review, "asr_available", lambda: True)
    review.audit.side_effect = [
        dict(passed=False, technical={"passed":True}, issues=["Thiếu lời"],
             motion={"unavailable":not available},
             speech=dict(passed=False,expected="An",transcript="",segments=[])),
        dict(passed=True,technical=dict(passed=True),issues=[])]
    queue(job,speech_check=check,retries=1,budget=2)
    wf.run(copy.deepcopy(job))
    assert wf.produce.await_count == expected
    assert wf.export.await_count == expected - 1


@pytest.mark.parametrize("response", [{}, {"score":101}, {"score":True}, {"score":85, "passed":False}])
def test_uncertain_frame_never_green(tmp_path, response):
    photo = tmp_path/"cast.jpg"
    Image.new("RGB", (100, 100)).save(photo)
    report = asyncio.run(qc.evaluate_visual_consistency(str(photo), None, "", AsyncMock(return_value=response)))
    assert report["passed"] is False
    missing = asyncio.run(qc.evaluate_visual_consistency(str(tmp_path/"none.jpg"), None, "", AsyncMock()))
    assert missing["passed"] is False and missing["unavailable"]


def test_stale_command_rejected_and_cover_route_checks_version(job):
    with pytest.raises(ValueError):
        queue(job, version=3)
    with pytest.raises(routes.HTTPException) as ex:
        routes.make_covers(job["id"], routes.CoverRequest(version=2))
    assert ex.value.status_code == 409

