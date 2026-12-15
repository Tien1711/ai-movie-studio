"""Opt-in, checkpointed production for guided Studio projects."""
import asyncio
import copy
import hashlib
import json
import tempfile
import time
from pathlib import Path

import studio_review
import studio_artwork
from consistency import partition_clip_segments, resolve_scene_cast
from muse_voice import remote_speaker_names, scene_voice_prompt


def series_cast(video, source):
    """Use anchored actors without replacing unrelated props/settings or writing to the source."""
    if not source or source.get("id") == video["id"]:
        raise ValueError("Chọn một tập khác làm chuẩn.")
    if not any(video.get(k) and video.get(k) == source.get(k)
               for k in ("story_project_id", "project_id", "series_title")):
        raise ValueError("Tập mẫu phải thuộc cùng loạt phim hoặc dự án.")
    if source.get("operation") or source.get("status") in ("queued", "running"):
        raise ValueError("Tập mẫu đang xử lý.")
    if any(s.get("clip") or s.get("frame") or s.get("speech") for s in video["scenes"]):
        raise ValueError("Chỉ nhập hồ sơ trước khi tạo tư liệu để tránh thay đổi cảnh cũ.")
    locked = {p["name"].strip().casefold(): p for p in source.get("cast", [])
              if p.get("kind", "character") == "character"}
    if not locked:
        raise ValueError("Tập mẫu chưa có nhân vật.")
    people = []
    for actor in video.get("cast", []):
        match = locked.pop(actor["name"].strip().casefold(), None) if actor.get("kind", "character") == "character" else None
        people.append({**actor, **copy.deepcopy(match), "name": actor["name"]} if match else actor)
    return people + copy.deepcopy(list(locked.values()))


def direction(video, index):
    shots = video["scenes"]
    pos = next(i for i, x in enumerate(shots) if x["index"] == index)
    shot = shots[pos]
    prev = shots[pos-1] if pos else {}
    cue = shot.get("direction") or shot.get("prompt") or ""
    remote = sorted(remote_speaker_names(video.get("cast", []), shot))
    visible = [p for p in shot.get("characters", []) if p not in remote]
    linked = bool(prev and not shot.get("new_segment") and prev.get("setting") == shot.get("setting"))
    if remote and not visible:
        lens = "Stay on the location or prop. No cut to a face. Offscreen speakers must remain outside the entire shot."
    elif shot.get("staging"):
        lens = "Follow the scene's specific framing, timing and cut cue. Preserve any scripted silence."
    elif pos == 0:
        lens = "Establish geography and the immediate dramatic question."
    elif pos == len(shots)-1:
        lens = "Hold on the consequence. Leave room for a quiet final reaction."
    elif shot.get("dialogue"):
        lens = "Medium close-up at eye level. Only the speaking character articulates."
    else:
        lens = "Reveal the action in a wider composition." if pos % 2 else "Use a detail or silent reaction for contrast."
    notes = [lens, "Respect the scripted shot and the reference over default camera suggestions."]
    if (video.get("workshop") or {}).get("auto_direct"):
        notes.append("Keep the same voice, accent and ambience level. No extra speech or music.")
        if linked:
            notes.extend(["Start from prior exit: " + str(prev.get("exit_state") or "")[:300],
                          "Previous audio for continuity only, do not replay events: " +
                          str(prev.get("sound") or "")[:300]])
    if remote:
        notes.append("Never show the following speakers speaking: " + ", ".join(remote))
    if linked:
        notes.extend(["Preserve 180 degree axis, light, costume, object states, gaze and motion from the previous shot.",
                      "Prior action (context only): " + str(prev.get("direction") or prev.get("prompt", ""))[:250]])
    if video.get("continuity_notes"):
        notes.append(str(video["continuity_notes"])[:1200])
    return {"instruction": " ".join(notes), "linked": linked, "remote": remote,
            "script": cue[:200], "index": index}


def input_signature(video, scene):
    fields = ("prompt", "direction", "dialogue", "voiceover", "duration", "setting",
              "characters", "frame", "clip", "new_segment", "voice", "reference", "staging", "sound")
    context = {k: video.get(k) for k in ("cast", "muse_narrator", "visual_style", "aspect_ratio",
                                         "clip_audio_mode", "clip_parallel_mode", "reference_mode",
                                         "continuity_notes", "voice")}
    context["scene"] = {k: scene.get(k) for k in fields}
    # Preserve existing receipts for shots without a scripted end frame.
    if scene.get("exit_state"):
        context["scene"]["exit_state"] = scene["exit_state"]
    context["plan"] = direction(video, scene["index"])
    if context["plan"]["linked"]:
        prev = next((s for s in video["scenes"] if s["index"] == scene["index"] - 1), {})
        context["previous"] = [prev.get(k) for k in ("frame", "last_frame", "clip")]
    return hashlib.sha256(json.dumps(context, sort_keys=True).encode()).hexdigest()


def enqueue(wf, vid, req):
    manager = wf.batch.BATCH_MANAGER
    with wf.batch._QUEUE_LOCK:
        video = manager.get_video(vid)
        if (not video or not video.get("guided") or video.get("comic") or not video.get("scenes")
                or video.get("updated_at") != req.version or video.get("operation") or video["status"] in wf.BUSY):
            raise ValueError("Bản dựng chưa sẵn sàng hoặc đã thay đổi. Hãy tải lại.")
        if req.mode == "audit" and not any(s.get("clip") for s in video["scenes"]):
            raise ValueError("Chưa có clip để kiểm tra.")
        if req.mode == "produce" and video.get("final_video_url"):
            raise ValueError("Tập đã xuất. Dùng kiểm tra hoặc tạo bản nháp mới.")
        if req.speech_check and not studio_review.asr_available():
            raise ValueError("Chưa cài faster-whisper hoặc chưa cấu hình STUDIO_WHISPER_PATH.")
        if req.speech_check and video.get("clip_audio_mode") != "native":
            raise ValueError("Đối chiếu thoại trước khi ghép cần chế độ tiếng gốc Muse.")
        if req.motion_check and wf.batch.active_muse_provider() != "browser":
            raise ValueError("Chấm hình bằng Muse cần chế độ Browser.")
        if req.mode == "produce" and not req.motion_check:
            raise ValueError("Cần chấm hình khi tự duyệt để xuất.")
        resume = {}
        if req.mode == "produce" and video.get("production_pending") and not req.acknowledge_pending:
            resume = copy.deepcopy(video["production_pending"])
            by_key = {str(s["index"]): s for s in video["scenes"]}
            for key, item in resume.items():
                if key not in by_key or not item.get("task") or item.get("stage") not in ("image", "clip"):
                    raise ValueError("Còn lượt chưa rõ kết quả. Kiểm tra Muse trước khi cho phép gửi mới.")
                if (req.source_episode or req.notes != (video.get("continuity_notes") or "")
                        or input_signature(video, by_key[key]) != item.get("signature")):
                    raise ValueError("Cảnh đã thay đổi. Kiểm tra lượt cũ trước khi cho phép gửi mới.")
        updates = {}
        if req.source_episode:
            if req.mode != "produce":
                raise ValueError("Chế độ kiểm tra không thay đổi nhân vật.")
            source = manager.get_video(req.source_episode)
            updates["cast"] = series_cast(video, source)
            updates["continuity_notes"] = req.notes or source.get("continuity_notes", "")
        elif req.mode == "produce":
            updates["continuity_notes"] = req.notes
        if req.mode == "produce":
            updates["production_pending"] = {}
        updates["operation"] = dict(action="production", options=req.model_dump(), inflight=resume,
                                    counts={}, active=[], errors=[], started=time.time(),
                                    prior=video["status"], prior_step=video.get("current_step"),
                                    prior_progress=video.get("progress", 0), prior_error=video.get("error"))
        updates.update(status="queued", error=None, current_step="Chờ kiểm tra và sản xuất")
        if not manager.update_video(vid, updates):
            raise ValueError("Không lưu được hàng đợi.")
    wf.batch.start_batch_worker()


def retryable_defect(report, options):
    motion = report.get("motion") or {}
    if motion.get("unavailable"):
        return False
    speech = report.get("speech") or {}
    if speech.get("passed") is False:
        # A possible accent/name mismatch must not trigger a paid retry.
        return bool(options.get("speech_check") and speech.get("expected")
                    and speech.get("transcript") == "" and speech.get("segments") == [])
    technical = report["technical"]
    return (motion.get("passed") is False or
            any(technical.get("checks", {}).get(k) == "fail"
                for k in ("duration", "black", "freeze", "audio_duration")) or
            "Thiếu đường tiếng gốc." in report.get("issues", []))


async def execute(wf, video):
    vid = video["id"]
    manager = wf.batch.BATCH_MANAGER
    op = video["operation"]
    opts = op["options"]
    audit_only = opts["mode"] == "audit"
    scenes = video["scenes"]
    report = op.setdefault("report", {"scenes": {}, "events": [], "started": op["started"]})
    counts = op["counts"]
    pending = op["inflight"]
    stop = wf.batch._BatchCancellation(vid)

    def persist(message, **changes):
        if stop.is_set():
            raise asyncio.CancelledError()
        payload = dict(operation=op, current_step=message[:360], production_report=report)
        if not audit_only:
            payload.update(scenes=scenes, cast=video.get("cast", []))
        if not manager.update_video(vid, {**payload, **changes}):
            raise asyncio.CancelledError()

    def record(idx, stage, note):
        report["events"] = (report["events"] + [dict(scene=idx, stage=stage, at=time.time(),
                                                       note=note[:240])])[-120:]
        persist(f"Cảnh {idx} · {note}")

    def progress(idx, message, extra=None):
        if extra and extra.get("browser_task"):
            pending[str(idx)]["task"] = extra["browser_task"]
            persist(f"Cảnh {idx} · {message}")
        elif time.monotonic() - progress.last > 2:
            progress.last = time.monotonic()
            persist(f"Cảnh {idx} · {message}")

    progress.last = -float("inf")

    async def create(scene, stage, work, fix=""):
        idx = scene["index"]
        key = str(idx)
        current = pending.get(key)
        if current:
            if current["stage"] != stage or not current.get("task"):
                raise ValueError("Chưa xác nhận lượt cũ. Kiểm tra Muse trước khi gửi lại.")
        else:
            if sum(counts.values()) >= opts["budget"]:
                raise ValueError("Đã hết hạn mức lượt tạo ảnh và video.")
            counts[stage] = counts.get(stage, 0) + 1
            pending[key] = current = {"stage": stage, "fix": fix, "started": time.time(),
                                      "signature": input_signature(video, scene)}
        record(idx, stage, "Đang tạo ảnh" if stage == "image" else "Đang dựng clip")
        local = dict(video, vision_qc=False, operation={
            "action": stage, "clip_parallel_mode": video.get("clip_parallel_mode", "sequential"),
            "browser_tasks": {key: current["task"]} if current.get("task") else {}})
        plan = direction(video, idx)
        local["director_notes"] = plan["instruction"]
        if current.get("fix"):
            local["director_notes"] += (
                " Previous take defects to AVOID (not actions to perform): " + current["fix"]
                + ". Preserve the reference composition and object identities through the cut. "
                "Use only the scripted camera motion, no extra zoom, pan or cut."
            )
        await wf.produce(local, scene, stage, work, progress)
        del pending[key]
        record(idx, stage, "Đã lưu tư liệu")

    async def review(scene):
        key = str(scene["index"])
        record(scene["index"], "review", "Đối chiếu clip đã nhận")
        result = await studio_review.audit(video, scene, opts, wf)
        report["scenes"][key] = result
        if not audit_only:
            scene["qc"] = result["technical"]
            scene["approved"] = result["passed"]
            scene["qc_accepted"] = False
            scene["error"] = None if result["passed"] else "; ".join(result["issues"])[:500]
        persist("Đã kiểm tra cảnh " + key)
        return result

    async def trim_if_safe(scene, result):
        technical = result["technical"]
        failures = {k for k, value in technical.get("checks", {}).items() if value == "fail"}
        if (audit_only or failures != {"duration"} or not opts.get("speech_check")
                or video.get("clip_audio_mode") != "native" or not result.get("speech")):
            return result
        target = float(scene["duration"])
        start = studio_review.trim_start(result["speech"], technical["duration_s"], target)
        if start is None:
            return result
        clip, last = wf.new_asset(vid, "mp4"), wf.new_asset(vid, "jpg")
        source = wf.asset_path(vid, scene["clip"])
        keep = False
        try:
            checks = await asyncio.to_thread(studio_review.trim_native, source, clip, start, target)
            if not checks["passed"] or not checks["has_audio"]:
                return result
            if not await asyncio.to_thread(wf.media.extract_last_frame, str(clip), str(last)):
                return result
            scene.update(previous_take=wf.take(scene), clip=clip.name, last_frame=last.name,
                         approved=False, qc_accepted=False, qc=checks)
            keep = True
            record(scene["index"], "trim", f"Giữ nguyên thoại, cắt từ {start:g}s và duyệt lại")
            return await review(scene)
        finally:
            if not keep:
                clip.unlink(missing_ok=True)
                last.unlink(missing_ok=True)

    async def handle(scene, work):
        key = str(scene["index"])
        if audit_only and not scene.get("clip"):
            raise ValueError("Thiếu clip.")
        prior = report["scenes"].get(key) or {}
        if not pending.get(key) and prior.get("passed") and prior.get("clip") == scene.get("clip"):
            return
        if not audit_only:
            saved = pending.get(key, {})
            if saved.get("signature") and saved["signature"] != input_signature(video, scene):
                raise ValueError("Đầu vào cảnh đã thay đổi. Hãy kiểm tra lượt Muse cũ.")
            if not scene.get("prompt"):
                raise ValueError("Thiếu kịch bản.")
            if video.get("clip_audio_mode") == "native":
                scene_voice_prompt(scene, video.get("cast", []), video.get("muse_narrator"))
            elif scene.get("dialogue"):
                resolve_scene_cast(scene, video.get("cast", []))
            if not scene.get("frame") or pending.get(key, {}).get("stage") == "image":
                await create(scene, "image", work)
            if not scene.get("frame_approved"):
                await wf.produce(video, scene, "vision_qc", work, progress)
                frame_report = scene.get("visual_qc", {})
                if not frame_report.get("passed"):
                    raise ValueError(frame_report.get("summary") or "Ảnh chưa đạt.")
                scene["frame_approved"] = True
                persist("Đã duyệt ảnh " + key)
            if not scene.get("clip") or pending.get(key, {}).get("stage") == "clip":
                await create(scene, "clip", work)
            if scene.get("clip_frame") != scene["frame"] or scene.get("stale_join"):
                raise ValueError("Clip không còn khớp khung đã duyệt.")
        result = await trim_if_safe(scene, await review(scene))
        retries = op.setdefault("retries", {})
        while (not audit_only and not result["passed"] and retries.get(key, 0) < opts["retries"]
               and retryable_defect(result, opts)):
            retries[key] = retries.get(key, 0) + 1
            await create(scene, "clip", work, "; ".join(result["issues"])[:380])
            result = await trim_if_safe(scene, await review(scene))
        if not result["passed"]:
            raise ValueError("; ".join(result["issues"]) or "Chưa đạt kiểm tra.")

    async def segment(ids, sem):
        async with sem:
            for idx in ids:
                if stop.is_set():
                    raise asyncio.CancelledError()
                scene = wf.selected_scene(video, idx)
                key = str(idx)
                if idx not in op["active"]:
                    op["active"].append(idx)
                try:
                    with tempfile.TemporaryDirectory(dir=wf.directory(vid)) as tmp:
                        await handle(scene, Path(tmp))
                except Exception as exc:
                    message = str(exc)[:450]
                    report["scenes"].setdefault(key, {}).update(passed=False, error=message)
                    if not audit_only:
                        scene.update(approved=False, error=message)
                    record(idx, "blocked", message)
                    if not audit_only:
                        break
                finally:
                    op["active"].remove(idx)
                    persist(f"Đã kiểm tra {len(report['scenes'])}/{len(scenes)} cảnh")
    async def pipeline():
        if not audit_only:
            if pending.get("preparation"):
                raise ValueError("Lần chuẩn bị trước chưa xác nhận xong. Kiểm tra kịch bản và chân dung.")
            missing = [s["index"] for s in scenes if not s.get("prompt")]
            if missing and not video.get("workshop"):
                raise ValueError("Chưa có yêu cầu viết kịch bản.")
            if missing and await wf.prepare_story(video):
                persist("Đã chốt mạch truyện", workshop=video["workshop"])
            write_size = 3
            while missing:
                pending["preparation"] = {"stage": "write"}
                record(missing[0], "write", "Đang viết kịch bản")
                batch = missing[:write_size]
                try:
                    await wf.write_beats(video, batch)
                except wf.MuseChatTimeout:
                    if len(batch) == 1:
                        raise
                    write_size = 1
                    record(batch[0], "write_retry", "Muse phản hồi chậm, chuyển sang viết từng cảnh")
                    continue
                missing = missing[len(batch):]
                del pending["preparation"]
                persist("Đã lưu kịch bản")
            portraits = [p for p in video.get("cast", []) if p.get("auto_cast") and not p.get("avatar")]
            # Existing approved frames already carry the cast. Reviewing or
            # exporting them must never require a new paid portrait.
            if portraits and any(not s.get("frame") for s in scenes):
                if sum(counts.values()) + len(portraits) > opts["budget"]:
                    raise ValueError("Không đủ hạn mức cho chân dung.")
                counts["portraits"] = len(portraits)
                pending["preparation"] = {"stage": "portraits"}
                persist("Đang vẽ chân dung")
                await wf.draw_cast(video, progress)
                del pending["preparation"]
                persist("Đã lưu chân dung")
        indices = [s["index"] for s in scenes]
        mode = video.get("clip_parallel_mode")
        if audit_only or mode == "full_parallel":
            groups = [[idx] for idx in indices]
        elif mode == "segment_parallel":
            groups = partition_clip_segments(scenes, indices, reference_mode=video.get("reference_mode", "chain"))
        else:
            groups = [indices]
        groups.sort(key=lambda g: not any(str(i) in pending for i in g))
        maximum = min(opts["workers"], len(groups))
        workers = min(2, maximum) if audit_only and not opts["motion_check"] else min(maximum, max(1, await wf.image_workers(maximum)))
        sem = asyncio.Semaphore(workers)
        await wf._gather_browser_jobs((segment(ids, sem) for ids in groups), sem, workers,
                                      workers if audit_only and not opts["motion_check"] else maximum)
        wf.refresh_joins(scenes)
        if pending or not all(report["scenes"].get(str(i), {}).get("passed") for i in indices):
            raise ValueError("Có cảnh cần kiểm tra. Xem báo cáo sản xuất trước khi tiếp tục.")
        if audit_only:
            return {}
        if not all(s.get("approved") and not s.get("stale_join") for s in scenes):
            raise ValueError("Điểm nối đã thay đổi. Kiểm tra cảnh liền kề trước khi xuất.")
        render = {"action": "narrated" if video.get("clip_audio_mode") == "narrated" else "compose",
                  "include_subtitles": opts["subtitles"], "allow_stills": False}
        persist("Đang ghép và kiểm tra bản cuối")
        with tempfile.TemporaryDirectory(dir=wf.directory(vid)) as tmp:
            inspection = await wf.export(video, render, Path(tmp), progress)
        if opts["cover"]:
            folder = wf.directory(vid)
            try:
                choices = await asyncio.to_thread(studio_artwork.variants, video, folder)
                report["covers"] = choices
                if not (folder / "thumbnail.cover.png").exists():
                    await asyncio.to_thread(studio_artwork.select, folder, choices[0]["index"])
            except Exception as exc:
                report["cover_error"] = str(exc)[:350]
        return dict(status="completed", progress=100, current_step="Đã xuất phim", inspection=inspection,
                    final_video_url=f"/api/batch-videos/{vid}/video",
                    srt_url=f"/api/batch-videos/{vid}/subtitles" if opts["subtitles"] else None,
                    include_subtitles=opts["subtitles"], error=None)

    try:
        updates = await pipeline()
        report["passed"] = True
    except Exception as exc:
        report.update(passed=False, error=str(exc)[:500])
        updates = dict(status="review", current_step="Cần kiểm tra", error=report["error"])
    if stop.is_set():
        raise asyncio.CancelledError()
    report.update(finished=time.time(), counts=counts, pending=copy.deepcopy(pending),
                  retries=op.get("retries", {}), mode=opts["mode"], budget=opts["budget"])
    if audit_only:
        updates = dict(status=op["prior"], current_step=op["prior_step"], progress=op["prior_progress"],
                       error=op["prior_error"])
    else:
        updates.update(scenes=scenes, cast=video.get("cast", []), production_pending=pending)
    manager.update_video(vid, {**updates, "operation": None, "production_report": report})

